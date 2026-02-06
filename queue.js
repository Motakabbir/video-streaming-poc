const { Queue, Worker } = require('bullmq');
const IORedis = require('ioredis');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobePath);
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const { PrismaClient } = require('@prisma/client');
const { S3Client } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const mime = require('mime-types');
const logger = require('./logger');

const prisma = new PrismaClient();

// Redis connection
const connection = new IORedis({
    host: process.env.REDIS_HOST || 'localhost',
    port: process.env.REDIS_PORT || 6379,
    maxRetriesPerRequest: null,
});

// Create Queue
const videoQueue = new Queue('video-transcoding', { connection });

// S3 Client
const s3Client = new S3Client({
    region: process.env.AWS_DEFAULT_REGION,
    endpoint: process.env.AWS_ENDPOINT,
    forcePathStyle: process.env.AWS_USE_PATH_STYLE_ENDPOINT === 'true',
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

const ALL_QUALITIES = [
    { name: '360p', height: 360, bitrate: '800k', bufsize: '1200k', audioBitrate: '96k' },
    { name: '480p', height: 480, bitrate: '1400k', bufsize: '2100k', audioBitrate: '128k' },
    { name: '720p', height: 720, bitrate: '2800k', bufsize: '4200k', audioBitrate: '128k' },
    { name: '1080p', height: 1080, bitrate: '5000k', bufsize: '7500k', audioBitrate: '192k' },
    { name: '1440p', height: 1440, bitrate: '9000k', bufsize: '13500k', audioBitrate: '192k' },
    { name: '2160p', height: 2160, bitrate: '17000k', bufsize: '25500k', audioBitrate: '192k' }
];

// Generate Thumbnail
async function generateThumbnail(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .screenshots({
                timestamps: ['10%'],
                filename: 'thumbnail.png',
                folder: path.dirname(outputPath),
                size: '1280x720'
            })
            .on('end', async () => {
                try {
                    // Optimize thumbnail with sharp
                    await sharp(outputPath)
                        .resize(1280, 720, { fit: 'cover' })
                        .jpeg({ quality: 85 })
                        .toFile(outputPath.replace('.png', '.jpg'));
                    
                    // Delete PNG
                    fs.unlinkSync(outputPath);
                    resolve(outputPath.replace('.png', '.jpg'));
                } catch (err) {
                    reject(err);
                }
            })
            .on('error', reject);
    });
}

// Get Video Metadata
async function getVideoMetadata(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            if (err) return reject(err);
            
            const videoStream = metadata.streams.find(s => s.codec_type === 'video');
            resolve({
                duration: metadata.format.duration,
                resolution: videoStream ? `${videoStream.width}x${videoStream.height}` : null,
                fileSize: metadata.format.size
            });
        });
    });
}

// Upload to S3
async function uploadFolderToS3(folderPath, videoId, io) {
    const files = fs.readdirSync(folderPath);
    const bucketName = process.env.AWS_BUCKET;
    const prefix = `videos/${videoId}`;
    let uploadedCount = 0;

    for (const file of files) {
        const filePath = path.join(folderPath, file);
        const fileContent = fs.readFileSync(filePath);
        const contentType = mime.lookup(filePath) || 'application/octet-stream';
        const key = `${prefix}/${file}`;

        const parallelUploads3 = new Upload({
            client: s3Client,
            params: {
                Bucket: bucketName,
                Key: key,
                Body: fileContent,
                ContentType: contentType,
                ACL: 'public-read'
            },
        });

        await parallelUploads3.done();
        uploadedCount++;
        
        // Update progress (80-100% range for S3 upload)
        const uploadProgress = 80 + Math.floor((uploadedCount / files.length) * 20);
        await prisma.video.update({
            where: { id: videoId },
            data: { progress: uploadProgress }
        });
        if (io) io.emit('video_progress', { id: videoId, progress: uploadProgress });
        
        logger.info(`Uploaded ${file} to S3 (${uploadedCount}/${files.length})`);
    }

    const baseUrl = process.env.AWS_URL.replace(/\/$/, '');
    return `${baseUrl}/${prefix}`;
}

// Transcode Video
async function transcodeVideo(inputPath, outputDir, videoId, targetQualities, io) {
    logger.info(`Starting transcoding for video ${videoId}`);

    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }

    let selectedQualities = ALL_QUALITIES;
    if (targetQualities && targetQualities.length > 0) {
        selectedQualities = ALL_QUALITIES.filter(q => targetQualities.includes(q.name));
    }
    if (selectedQualities.length === 0) {
        selectedQualities = [ALL_QUALITIES[0]];
    }

    const ffmpegCommand = ffmpeg(inputPath);
    const options = [
        '-c:v h264', '-crf 22', '-g 48', '-keyint_min 48',
        '-sc_threshold 0', '-reset_timestamps 1', '-preset veryfast',
        '-c:a aac', '-ar 48000'
    ];

    const streamMap = [];
    selectedQualities.forEach((q, index) => {
        options.push('-map 0:v:0', '-map 0:a:0');
        options.push(`-filter:v:${index} scale=w=-2:h=${q.height}`);
        options.push(`-maxrate:v:${index} ${q.bitrate}`, `-bufsize:v:${index} ${q.bufsize}`);
        options.push(`-b:a:${index} ${q.audioBitrate}`);
        streamMap.push(`v:${index},a:${index}`);
    });

    options.push('-f hls', '-hls_time 6', '-hls_playlist_type vod',
        '-hls_flags independent_segments', '-var_stream_map', streamMap.join(' '),
        '-master_pl_name master.m3u8',
        '-hls_segment_filename ' + path.join(outputDir, 'v%v_segment%d.ts')
    );

    return new Promise((resolve, reject) => {
        let totalDuration = 0;

        ffmpegCommand
            .addOptions(options)
            .output(path.join(outputDir, 'v%v_code.m3u8'))
            .on('start', (commandLine) => {
                logger.info(`FFmpeg command: ${commandLine}`);
            })
            .on('codecData', (data) => {
                totalDuration = parseInt(data.duration.replace(/:/g, ''));
            })
            .on('progress', async (progress) => {
                if (totalDuration > 0 && progress.timemark) {
                    const time = parseInt(progress.timemark.replace(/:/g, ''));
                    const percent = Math.min(Math.floor((time / totalDuration) * 80), 80); // 0-80% for transcoding
                    
                    await prisma.video.update({
                        where: { id: videoId },
                        data: { progress: percent }
                    });
                    if (io) io.emit('video_progress', { id: videoId, progress: percent });
                }
            })
            .on('end', async () => {
                logger.info(`Transcoding finished for video ${videoId}`);
                resolve();
            })
            .on('error', (err) => {
                logger.error(`Transcoding error for video ${videoId}: ${err.message}`);
                reject(err);
            })
            .run();
    });
}

// Worker
const createWorker = (io) => {
    const worker = new Worker('video-transcoding', async (job) => {
        const { videoId, inputPath, outputDir, qualities } = job.data;
        
        logger.info(`Processing job for video ${videoId}`);

        try {
            // Get video metadata
            const metadata = await getVideoMetadata(inputPath);
            await prisma.video.update({
                where: { id: videoId },
                data: {
                    duration: metadata.duration,
                    resolution: metadata.resolution,
                    fileSize: metadata.fileSize,
                    progress: 5
                }
            });
            io.emit('video_progress', { id: videoId, progress: 5 });

            // Generate thumbnail
            const thumbnailPath = path.join(outputDir, 'thumbnail.png');
            const finalThumbnailPath = await generateThumbnail(inputPath, thumbnailPath);
            logger.info(`Thumbnail generated for video ${videoId}`);
            
            await prisma.video.update({
                where: { id: videoId },
                data: { progress: 10 }
            });
            io.emit('video_progress', { id: videoId, progress: 10 });

            // Transcode video
            await transcodeVideo(inputPath, outputDir, videoId, qualities, io);

            let s3Url = null;
            let thumbnailUrl = null;

            // Upload to S3 if enabled
            if (process.env.MEDIA_DISK === 's3') {
                logger.info(`Uploading to S3 for video ${videoId}`);
                const baseUrl = await uploadFolderToS3(outputDir, videoId, io);
                s3Url = `${baseUrl}/master.m3u8`;
                thumbnailUrl = `${baseUrl}/thumbnail.jpg`;

                // Cleanup local files
                if (fs.existsSync(outputDir)) {
                    fs.rmSync(outputDir, { recursive: true, force: true });
                }
                if (fs.existsSync(inputPath)) {
                    fs.unlinkSync(inputPath);
                }
                logger.info(`Cleaned up local files for video ${videoId}`);
            } else {
                thumbnailUrl = `/videos/${videoId}/thumbnail.jpg`;
            }

            // Update video status to finished
            await prisma.video.update({
                where: { id: videoId },
                data: {
                    status: 'finished',
                    s3Url,
                    thumbnailUrl,
                    progress: 100,
                    errorMessage: null
                }
            });

            io.emit('video_updated', { id: videoId, status: 'finished', s3Url, thumbnailUrl, progress: 100 });
            logger.info(`Video ${videoId} processing completed successfully`);

        } catch (error) {
            logger.error(`Error processing video ${videoId}: ${error.message}`);
            
            await prisma.video.update({
                where: { id: videoId },
                data: {
                    status: 'failed',
                    errorMessage: error.message,
                    progress: 0
                }
            });

            io.emit('video_updated', { id: videoId, status: 'failed', errorMessage: error.message });
            throw error;
        }
    }, { connection, concurrency: 2 }); // Process 2 videos at a time

    worker.on('completed', (job) => {
        logger.info(`Job ${job.id} completed`);
    });

    worker.on('failed', (job, err) => {
        logger.error(`Job ${job.id} failed: ${err.message}`);
    });

    return worker;
};

module.exports = { videoQueue, createWorker };
