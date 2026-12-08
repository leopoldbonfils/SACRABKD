const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const { connectDB, sequelize } = require('./config/db');
const errorHandler = require('./middleware/errorHandler');
const { uploadSingle } = require('./middleware/upload');
const { protect, restrictTo } = require('./middleware/auth');
const { cloudinary } = require('./config/cloudinary');
const { validateJwtSecretOrThrow } = require('./config/security');

// Initialize Express App
const app = express();

// Proxy trust (ISS-011a): forwarded headers (X-Forwarded-For) are ignored unless the operator
// states how many reverse-proxy hops sit in front of the API. Only a hop count is accepted
// (never `true` or subnet lists), so clients cannot spoof their IP to dodge rate limits.
const trustProxyHops = process.env.TRUST_PROXY_HOPS;
if (trustProxyHops !== undefined && trustProxyHops !== '') {
  if (!/^\d+$/.test(trustProxyHops)) {
    console.error('Invalid TRUST_PROXY_HOPS: must be a non-negative integer (number of trusted reverse proxies).');
    process.exit(1);
  }
  app.set('trust proxy', Number(trustProxyHops));
}

// Media-management roles (ISS-015)
const MEDIA_ROLES = ['super_admin', 'admin', 'editor'];

// Standard Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve local static file uploads
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Import Routes
const authRoutes = require('./routes/authRoutes');
const newsRoutes = require('./routes/newsRoutes');
const eventRoutes = require('./routes/eventRoutes');
const galleryRoutes = require('./routes/galleryRoutes');
const videoRoutes = require('./routes/videoRoutes');
const researchRoutes = require('./routes/researchRoutes');
const memberRoutes = require('./routes/memberRoutes');
const contactRoutes = require('./routes/contactRoutes');

// Mount Routes
app.use('/api/auth', authRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/gallery', galleryRoutes);
app.use('/api/videos', videoRoutes);
app.use('/api/research', researchRoutes);
app.use('/api/members', memberRoutes);
app.use('/api/contact', contactRoutes);

// General/Generic Upload route for admin's uploadService.js
app.post('/api/upload', protect, restrictTo(...MEDIA_ROLES), uploadSingle('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'No file uploaded' });
  }
  res.json({ url: req.file.url });
});

// Generic Delete uploaded file route for admin's uploadService.js
app.delete('/api/upload', protect, restrictTo(...MEDIA_ROLES), async (req, res) => {
  const { fileKey } = req.body || {};
  if (!fileKey || typeof fileKey !== 'string') {
    return res.status(400).json({ message: 'File key/url is required' });
  }

  try {
    // If it's a Cloudinary file, parse public_id and delete it
    if (fileKey.includes('cloudinary.com')) {
      // ISS-015: only assets in this account's SACRA folders may be deleted through this route.
      let parsed;
      try { parsed = new URL(fileKey); } catch { parsed = null; }
      const cloud = process.env.CLOUDINARY_CLOUD_NAME;
      if (!parsed || parsed.hostname !== 'res.cloudinary.com' || !cloud ||
          !parsed.pathname.startsWith(`/${cloud}/`) || !parsed.pathname.includes('/sacra/')) {
        return res.status(400).json({ message: 'File is not a SACRA media asset' });
      }
      // e.g. https://res.cloudinary.com/demo/image/upload/v123456/sacra/images/filename.jpg
      const parts = fileKey.split('/');
      const publicIdWithExtension = parts.slice(parts.indexOf('upload') + 2).join('/'); // sacra/images/filename.jpg
      const publicId = publicIdWithExtension.substring(0, publicIdWithExtension.lastIndexOf('.'));
      
      let resourceType = 'image';
      if (fileKey.includes('/video/')) resourceType = 'video';
      else if (fileKey.includes('/raw/')) resourceType = 'raw';

      await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
    } else {
      // Local file delete
      const filename = path.basename(fileKey);
      const localPath = path.join(__dirname, 'uploads', filename);
      if (fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }
    }
    res.json({ message: 'File deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Resources Placeholder route to prevent 404 for dashboard Library
app.use('/api/resources', (req, res) => res.json([]));

// Test Endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date() });
});

// Global Error Handler Middleware
app.use(errorHandler);

// Start server after connecting to PostgreSQL DB and syncing models
const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    // ISS-004: refuse to start without a strong JWT secret (fatal in production, warning in dev)
    validateJwtSecretOrThrow();

    // Connect to database
    await connectDB();
    
    // Sync models - in development we can use { alter: true } or { force: false }
    // Force: false ensures we do NOT wipe existing tables
    await sequelize.sync({ force: false });
    console.log('PostgreSQL database schemas synchronized successfully.');

    app.listen(PORT, () => {
      console.log(`Express server running on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error.message);
    process.exit(1);
  }
};

startServer();
