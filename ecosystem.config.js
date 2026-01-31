module.exports = {
  apps: [{
    name: 'heyhomex-dev-video',
    script: './index.js',
    cwd: '/var/www/heyhomex/dev-video.heyhomex.orangebd.com',
    env: {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://dev_heyhomex_user:dev_heyhomex_pass@localhost:5432/video_dev_heyhomex'
    }
  }]
};
