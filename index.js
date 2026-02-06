const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const cron = require('node-cron');

const { PrismaClient } = require('@prisma/client');
const http = require('http');
const { Server } = require('socket.io');
const logger = require('./logger');
const { videoQueue, createWorker } = require('./queue');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

const prisma = new PrismaClient();

app.use(cors());

// Ensure directories exist
const uploadDir = path.join(__dirname, 'videos', 'temp');
const publicDir = path.join(__dirname, 'public');

if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}
if (!fs.existsSync(publicDir)) {
    fs.mkdirSync(publicDir, { recursive: true });
}

// Configure Multer for file upload
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

const upload = multer({ storage: storage });

app.use(express.json());

// Start worker
const worker = createWorker(io);
logger.info('Video transcoding worker started');

// Cleanup scheduler - runs daily at 2 AM
cron.schedule('0 2 * * *', async () => {
    logger.info('Running cleanup scheduler...');
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    
    try {
        // Delete temp files older than 1 day
        const tempFiles = fs.readdirSync(uploadDir);
        tempFiles.forEach(file => {
            const filePath = path.join(uploadDir, file);
            const stats = fs.statSync(filePath);
            if (stats.mtime < oneDayAgo) {
                fs.unlinkSync(filePath);
                logger.info(`Deleted old temp file: ${file}`);
            }
        });
        
        // Clean up failed videos older than 7 days
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const result = await prisma.video.deleteMany({
            where: {
                status: 'failed',
                createdAt: { lt: sevenDaysAgo }
            }
        });
        logger.info(`Deleted ${result.count} old failed videos`);
    } catch (error) {
        logger.error(`Cleanup error: ${error.message}`);
    }
});

// Upload Endpoint
app.post('/upload', upload.single('video'), async (req, res) => {
    if (!req.file) {
        return res.status(400).send('No file uploaded.');
    }

    const filename = req.file.filename;
    let qualities = req.body.qualities;
    if (typeof qualities === 'string') {
        qualities = qualities.split(',');
    }

    try {
        const video = await prisma.video.create({
            data: {
                title: req.file.originalname,
                filename: filename,
                status: 'processing',
                progress: 0
            }
        });

        const videoId = video.id;
        const outputDir = path.join(publicDir, 'videos', videoId);

        logger.info(`Video uploaded: ${req.file.path}, ID: ${videoId}`);

        // Add job to queue
        await videoQueue.add('transcode', {
            videoId,
            inputPath: req.file.path,
            outputDir,
            qualities: qualities || ['720p', '1080p', '2160p']
        });

        logger.info(`Job added to queue for video ${videoId}`);

        res.json({
            message: 'Video upload started. Transcoding in progress...',
            videoId: videoId,
            status: 'processing'
        });
    } catch (error) {
        logger.error(`Error creating video record: ${error.message}`);
        res.status(500).send("Database error");
    }
});

// GET all videos with Pagination and Search
app.get('/videos', async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const search = req.query.search || '';
        const status = req.query.status || ''; // all, processing, finished, failed
        const skip = (page - 1) * limit;

        const where = {
            title: {
                contains: search,
                mode: 'insensitive', // Case-insensitive search
            },
        };

        // Add status filter if provided
        if (status && status !== 'all') {
            where.status = status;
        }

        const [videos, total] = await prisma.$transaction([
            prisma.video.findMany({
                where: where,
                orderBy: { createdAt: 'desc' },
                skip: skip,
                take: limit,
            }),
            prisma.video.count({ where: where }),
        ]);

        // Convert BigInt fields to numbers for JSON serialization
        const serializedVideos = videos.map(video => ({
            ...video,
            fileSize: video.fileSize ? Number(video.fileSize) : null,
            viewCount: Number(video.viewCount),
            progress: Number(video.progress),
        }));

        res.json({
            data: serializedVideos,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error) {
        console.error("Error fetching videos:", error);
        res.status(500).send("Error fetching videos");
    }
});

// RETRY failed video
app.post('/videos/:id/retry', async (req, res) => {
    const { id } = req.params;
    try {
        const video = await prisma.video.findUnique({ where: { id } });
        if (!video) {
            return res.status(404).send("Video not found");
        }

        if (video.status !== 'failed') {
            return res.status(400).send("Only failed videos can be retried");
        }

        // Check if original file still exists
        const originalPath = path.join(uploadDir, video.filename);
        if (!fs.existsSync(originalPath)) {
            return res.status(400).send("Original video file not found. Please re-upload.");
        }

        // Update status to processing
        await prisma.video.update({
            where: { id },
            data: { status: 'processing', s3Url: null, progress: 0, errorMessage: null }
        });

        io.emit('video_updated', { id, status: 'processing', s3Url: null, progress: 0 });

        // Add job to queue again
        const outputDir = path.join(publicDir, 'videos', id);
        const qualities = req.body.qualities || ['720p', '1080p', '2160p'];

        await videoQueue.add('transcode', {
            videoId: id,
            inputPath: originalPath,
            outputDir,
            qualities
        });

        logger.info(`Retry job added to queue for video ${id}`);

        res.json({
            message: 'Video retry started. Transcoding in progress...',
            videoId: id,
            status: 'processing'
        });
    } catch (error) {
        logger.error(`Error retrying video: ${error.message}`);
        res.status(500).send("Error retrying video");
    }
});

// DELETE video
app.delete('/videos/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const video = await prisma.video.findUnique({ where: { id } });
        if (!video) {
            return res.status(404).send("Video not found");
        }

        // Optional: Check if processing (or allow force delete)
        // if (video.status === 'processing') {
        //     return res.status(400).send("Cannot delete while processing");
        // }

        await prisma.video.delete({ where: { id } });

        // Delete files
        // 1. Delete original upload (if we kept it there, but Multer puts it in 'videos/temp' with a generated name)
        // logic for deleting original file might need the path if we want to be strict.
        // req.file.path was uploadDir + filename.
        const originalPath = path.join(uploadDir, video.filename);
        if (fs.existsSync(originalPath)) {
            fs.unlinkSync(originalPath);
        }

        // 2. Delete HLS output folder
        const hlsDir = path.join(publicDir, 'videos', id);
        if (fs.existsSync(hlsDir)) {
            fs.rmSync(hlsDir, { recursive: true, force: true });
        }

        io.emit('video_deleted', { id });
        res.send("Video deleted successfully");

    } catch (error) {
        logger.error(`Error deleting video: ${error.message}`);
        res.status(500).send("Error deleting video");
    }
});

// Increment view count
app.post('/videos/:id/view', async (req, res) => {
    const { id } = req.params;
    try {
        await prisma.video.update({
            where: { id },
            data: { viewCount: { increment: 1 } }
        });
        res.json({ success: true });
    } catch (error) {
        logger.error(`Error updating view count: ${error.message}`);
        res.status(500).json({ success: false });
    }
});

// Download original video file
app.get('/videos/:id/download', async (req, res) => {
    const { id } = req.params;
    try {
        const video = await prisma.video.findUnique({
            where: { id }
        });

        if (!video) {
            return res.status(404).json({ error: 'Video not found' });
        }

        if (video.status !== 'finished') {
            return res.status(400).json({ error: 'Video is not ready for download' });
        }

        // Check if original file still exists
        const originalPath = path.join(uploadDir, video.filename);
        if (!fs.existsSync(originalPath)) {
            return res.status(404).json({ error: 'Original file not found' });
        }

        // Set headers for download
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${video.title}"`);
        
        // Get file stats for Content-Length
        const stats = fs.statSync(originalPath);
        res.setHeader('Content-Length', stats.size);

        // Stream the file
        const fileStream = fs.createReadStream(originalPath);
        fileStream.pipe(res);

        fileStream.on('error', (error) => {
            logger.error(`Error streaming file ${id}: ${error.message}`);
            res.status(500).json({ error: 'Error downloading file' });
        });

    } catch (error) {
        logger.error(`Error downloading video ${id}: ${error.message}`);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Download video thumbnail
app.get('/videos/:id/thumbnail/download', async (req, res) => {
    const { id } = req.params;
    try {
        const video = await prisma.video.findUnique({
            where: { id }
        });

        if (!video) {
            return res.status(404).json({ error: 'Video not found' });
        }

        if (video.status !== 'finished' || !video.thumbnailUrl) {
            return res.status(400).json({ error: 'Thumbnail not available' });
        }

        // Check if thumbnail file exists
        const thumbnailPath = path.join(__dirname, 'public', video.thumbnailUrl.replace(/^\//, ''));
        if (!fs.existsSync(thumbnailPath)) {
            return res.status(404).json({ error: 'Thumbnail file not found' });
        }

        // Set headers for download
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Disposition', `attachment; filename="${video.title.replace(/\.[^/.]+$/, '')}_thumbnail.jpg"`);

        // Get file stats for Content-Length
        const stats = fs.statSync(thumbnailPath);
        res.setHeader('Content-Length', stats.size);

        // Stream the file
        const fileStream = fs.createReadStream(thumbnailPath);
        fileStream.pipe(res);

        fileStream.on('error', (error) => {
            logger.error(`Error streaming thumbnail ${id}: ${error.message}`);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error downloading thumbnail' });
            }
        });

    } catch (error) {
        logger.error(`Error downloading thumbnail ${id}: ${error.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Internal server error' });
        }
    }
});

app.use(express.static('public'));

const PORT = 4000;
server.listen(PORT, async () => {
    logger.info(`Server running on port ${PORT}`);

    // Crash Recovery: Mark stuck 'processing' videos as 'failed'
    // try {
    //     const result = await prisma.video.updateMany({
    //         where: { status: 'processing' },
    //         data: { 
    //             status: 'failed',
    //             errorMessage: 'Processing interrupted by server restart',
    //             progress: 0
    //         }
    //     });
    //     if (result.count > 0) {
    //         console.log(`Crash recovery: Marked ${result.count} stuck videos as 'failed'.`);
    //     }
    // } catch (error) {
    //     console.error(`Error during crash recovery: ${error.message}`);
    // }
});
