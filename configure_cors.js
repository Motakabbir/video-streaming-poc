const fs = require('fs');
const path = require('path');
const { S3Client, PutBucketCorsCommand } = require('@aws-sdk/client-s3');

// Manually load .env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    const envConfig = fs.readFileSync(envPath, 'utf8');
    envConfig.split('\n').forEach(line => {
        const [key, ...valueParts] = line.split('=');
        if (key && valueParts.length > 0) {
            const value = valueParts.join('=').trim().replace(/^["']|["']$/g, '');
            process.env[key.trim()] = value;
        }
    });
}

const s3Client = new S3Client({
    region: process.env.AWS_DEFAULT_REGION,
    endpoint: process.env.AWS_ENDPOINT,
    forcePathStyle: process.env.AWS_USE_PATH_STYLE_ENDPOINT === 'true',
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
});

async function configureCors() {
    console.log("Starting CORS configuration...");
    const bucketName = process.env.AWS_BUCKET;
    console.log(`Bucket: ${bucketName}`);
    console.log(`Endpoint: ${process.env.AWS_ENDPOINT}`);

    const corsParams = {
        Bucket: bucketName,
        CORSConfiguration: {
            CORSRules: [
                {
                    AllowedHeaders: ['*'],
                    AllowedMethods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE'],
                    AllowedOrigins: ['*'],
                    ExposeHeaders: []
                }
            ]
        }
    };

    try {
        const command = new PutBucketCorsCommand(corsParams);
        await s3Client.send(command);
        console.log(`Successfully configured CORS for bucket: ${bucketName}`);
    } catch (err) {
        console.error("Error configuring CORS:", err);
    }
}

configureCors();
