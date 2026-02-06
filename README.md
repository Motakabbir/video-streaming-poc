# Video Streaming POC

A production-ready YouTube-like video streaming platform built with Node.js, Express, FFmpeg, BullMQ, and Prisma. Features include video upload, multi-quality HLS transcoding (360p to 4K), S3 storage integration, queue-based processing, real-time progress tracking, and thumbnails.

## ✨ Features

### Core Features
- **Video Upload**: Drag-and-drop interface with progress tracking
- **Transcoding**: Automatic transcoding to HLS format with multiple resolutions (360p, 480p, 720p, 1080p, 2K, 4K)
- **Adaptive Streaming**: HLS playback using `hls.js`
- **Queue System**: BullMQ for reliable job processing (2 concurrent jobs)
- **Real-time Progress**: Socket.IO for live transcoding progress updates
- **High-Resolution Thumbnails**: Auto-generated 1280x720 JPEG thumbnails with Sharp
- **Download Support**: Download original video files and thumbnails
- **Enhanced Metadata**: Duration, resolution, file size tracking
- **View Counter**: Track video popularity

### Storage
- Local filesystem storage
- Optional S3-compatible cloud storage (AWS, Contabo, Huawei Cloud, etc.)
- Automatic local cleanup after S3 upload

### UI/UX
- Responsive design (mobile-friendly)
- Server-side pagination
- Search functionality
- Status filtering (All/Processing/Finished/Failed)
- Retry failed videos
- Real-time status updates
- Progress bars for transcoding
- High-resolution video thumbnails with download option
- Download original video files
- Error messages display

### Production Features
- **Queue System**: BullMQ with Redis for reliable job processing
- **Logging**: Winston for structured logging (console + file)
- **Error Handling**: Detailed error messages and recovery
- **Cleanup Scheduler**: Auto-delete old temp files and failed videos
- **Crash Recovery**: Marks stuck videos as failed on restart
- **Concurrency Control**: Process 2 videos simultaneously

## Prerequisites

- **Node.js** (v18 or higher recommended)
- **PostgreSQL** (running locally or remotely)
- **Redis** (for queue system)
- **FFmpeg** (installed via `ffmpeg-static` in the project)

## Installation

1.  **Clone the repository**:
    ```bash
    git clone <repository-url>
    cd video-streaming-poc
    ```

2.  **Install dependencies**:
    ```bash
    npm install
    ```

3.  **Database Config**:
    Ensure you have a PostgreSQL database running. Update the `DATABASE_URL` in your `.env` file (see Configuration).

4.  **Start Redis**:
    ```bash
    redis-server
    # Or on Linux:
    sudo systemctl start redis
    ```

5.  **Run Migrations**:
    Apply the database schema:
    ```bash
    npx prisma migrate dev
    ```

## Configuration

Create a `.env` file in the root directory with the following variables:

```env
# Database
DATABASE_URL="postgresql://user:password@localhost:5432/video_poc"

# Redis Configuration (Required for Queue System)
REDIS_HOST="localhost"
REDIS_PORT=6379

# S3 Storage (Optional)
# Set AWS_CONNECTION to true to upload transcoded files to S3.
AWS_CONNECTION=true
FILESYSTEM_DISK="public"
MEDIA_DISK="s3"

# AWS / S3 Compatible Storage Credentials
AWS_ACCESS_KEY_ID="your-access-key"
AWS_SECRET_ACCESS_KEY="your-secret-key"
AWS_DEFAULT_REGION="me-east-1"
AWS_ENDPOINT="https://obs.me-east-1.myhuaweicloud.com"
AWS_BUCKET="your-bucket-name"
AWS_URL="https://storage.sanvees.com"
AWS_USE_PATH_STYLE_ENDPOINT=false

# Logging (Optional)
LOG_LEVEL="info"  # debug, info, warn, error
```

## Architecture

### Queue System
- **BullMQ** with Redis for reliable job processing
- Concurrency: 2 videos processed simultaneously
- Automatic retry on failure
- Job progress tracking

### Transcoding Pipeline
1. Upload video → Create database record
2. Add job to queue
3. Worker picks up job:
   - Extract metadata (duration, resolution, file size)
   - Generate thumbnail (640x360, optimized JPEG)
   - Transcode to HLS with selected qualities (0-80% progress)
   - Upload to S3 if enabled (80-100% progress)
   - Cleanup local files
   - Update database with final status

### Real-time Updates
- Socket.IO for live progress updates
- Progress events: 0-100%
- Status changes: processing → finished/failed
- Automatic UI refresh

### Cleanup Scheduler
- Runs daily at 2 AM
- Deletes temp files older than 1 day
- Removes failed videos older than 7 days
- Logged via Winston

## Running the Application

Start the development server:

```bash
npm run dev
```

The server will start on **port 4000**.
Access the application at: [http://localhost:4000](http://localhost:4000)

## Project Structure

- `index.js`: Main server file handling uploads, API routes, and Socket.IO
- `queue.js`: BullMQ worker for video transcoding jobs
- `logger.js`: Winston logger configuration
- `prisma/schema.prisma`: Database schema definition
- `public/`: Static frontend files (`index.html`, `videos.html`)
- `videos/temp/`: Temporary storage for uploaded videos
- `public/videos/`: HLS output and thumbnails
- `logs/`: Application logs (error.log, combined.log)

## API Endpoints

### Upload Video
```http
POST /upload
Content-Type: multipart/form-data

Fields:
- video: File (required)
- qualities: String (comma-separated: "720p,1080p,2160p")

Response:
{
  "message": "Video upload started. Transcoding in progress...",
  "videoId": "uuid",
  "status": "processing"
}
```

### List Videos
```http
GET /videos?page=1&limit=10&search=query&status=all

Response:
{
  "data": [...videos],
  "total": 100,
  "page": 1,
  "totalPages": 10
}
```

### Retry Failed Video
```http
POST /videos/:id/retry
Content-Type: application/json

Body:
{
  "qualities": ["720p", "1080p", "2160p"]
}
```

### Delete Video
```http
DELETE /videos/:id
```

### Increment View Count
```http
POST /videos/:id/view
```

### Download Original Video
```http
GET /videos/:id/download

Response:
- Content-Type: application/octet-stream
- Content-Disposition: attachment; filename="video.mp4"
- Streams the original uploaded video file
```

### Download Video Thumbnail
```http
GET /videos/:id/thumbnail/download

Response:
- Content-Type: image/jpeg
- Content-Disposition: attachment; filename="video_thumbnail.jpg"
- Streams the video thumbnail image
```

## Socket.IO Events

### Client → Server
- Connection established automatically

### Server → Client
```javascript
// Progress update (0-100%)
socket.on('video_progress', (data) => {
  // { id, progress }
});

// Status update
socket.on('video_updated', (data) => {
  // { id, status, s3Url, thumbnailUrl, progress }
});

// Video deleted
socket.on('video_deleted', (data) => {
  // { id }
});
```

## Technology Stack

### Backend
- **Node.js** + **Express.js** - Web server
- **Socket.IO** - Real-time updates
- **BullMQ** - Job queue system
- **Redis** - Queue storage
- **Prisma** - ORM for PostgreSQL
- **FFmpeg** (via fluent-ffmpeg) - Video transcoding
- **Sharp** - Image processing
- **Winston** - Logging
- **node-cron** - Task scheduler

### Frontend
- **Vanilla JavaScript** - No framework
- **HLS.js** - Video streaming
- **Socket.IO Client** - Real-time updates

### Storage
- **PostgreSQL** - Database
- **Local Filesystem** - Temporary storage
- **S3-compatible** - Cloud storage (optional)

## Improvements Implemented

### ✅ Queue System (BullMQ + Redis)
- Reliable job processing with automatic retries
- Concurrency control (2 simultaneous jobs)
- Job persistence across server restarts
- Better resource management

### ✅ Real-time Progress Tracking
- 0-100% progress updates via Socket.IO
- Visual progress bars in UI
- Transcoding: 0-80%
- S3 Upload: 80-100%

### ✅ Thumbnail Generation
- Auto-generated at 10% of video duration
- Optimized to 640x360 JPEG
- Sharp for image processing
- Displayed in video list

### ✅ Enhanced Metadata
- Video duration (HH:MM:SS format)
- Resolution (e.g., 1920x1080)
- File size tracking
- View counter

### ✅ Better Error Handling
- Winston structured logging
- Error messages stored in database
- Detailed error display in UI
- Crash recovery on restart

### ✅ Cleanup Scheduler
- Daily cleanup at 2 AM
- Removes temp files > 1 day old
- Deletes failed videos > 7 days old
- Logged for audit trail

## Performance Optimizations

1. **Queue-based Processing**: Non-blocking uploads, better scalability
2. **Concurrent Transcoding**: Process 2 videos simultaneously
3. **Progress Tracking**: Reduces user uncertainty
4. **Thumbnail Caching**: Faster list page loading
5. **Cleanup Automation**: Prevents disk space issues

## Monitoring & Debugging

### Logs Location
```bash
logs/
├── combined.log  # All logs
└── error.log     # Error logs only
```

### View Logs
```bash
# Follow combined logs
tail -f logs/combined.log

# Search for errors
grep "ERROR" logs/combined.log

# View last 100 lines
tail -n 100 logs/combined.log
```

### Check Queue Status
```bash
# Redis CLI
redis-cli

# List all queues
KEYS bull:video-transcoding:*

# Check queue length
LLEN bull:video-transcoding:wait
```

## Troubleshooting

### Redis Connection Error
```bash
# Start Redis
redis-server

# Or on Linux
sudo systemctl start redis

# Verify Redis is running
redis-cli ping
# Should return: PONG
```

### FFmpeg Not Found
Already included via `ffmpeg-static`, no action needed.

### Port Already in Use
```bash
# Kill process on port 4000
lsof -ti:4000 | xargs kill -9
```

### Database Connection Error
Check `.env` file `DATABASE_URL` is correct:
```bash
# Test connection
npx prisma db push
```

## Future Enhancements

### Phase 2 (Recommended)
- [ ] User authentication & authorization
- [ ] Video comments & likes
- [ ] Subtitle/caption support (SRT/VTT)
- [ ] Playlist management
- [ ] Share functionality

### Phase 3 (Advanced)
- [ ] CDN integration
- [ ] Analytics dashboard
- [ ] Recommended videos algorithm
- [ ] Live streaming support
- [ ] Mobile app (React Native)

### DevOps
- [ ] Docker containerization
- [ ] CI/CD pipeline
- [ ] Unit & integration tests
- [ ] API documentation (Swagger)
- [ ] Rate limiting
- [ ] Caching strategy (Redis)

## License

ISC

## Contributing

Pull requests are welcome. For major changes, please open an issue first.
