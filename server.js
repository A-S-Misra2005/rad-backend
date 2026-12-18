require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const streamifier = require('streamifier');
const { RtcTokenBuilder, RtcRole } = require('agora-access-token');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// 1. Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// 2. Configure Multer (memory storage with 10 MB image cap)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// 3. MongoDB Connection Helper
const MONGODB_URI = process.env.MONGODB_URI;
let lastDbError = null;

async function connectToDatabase() {
  if (!MONGODB_URI) {
    lastDbError = 'MONGODB_URI is not set in environment variables';
    console.error('❌', lastDbError);
    return;
  }
  if (mongoose.connection.readyState === 1) return;

  try {
    await mongoose.connect(MONGODB_URI, {
      dbName: process.env.MONGODB_DB_NAME || 'rad_db',
      serverSelectionTimeoutMS: 15000,
    });
    lastDbError = null;
    console.log('✅ Connected to MongoDB');
  } catch (err) {
    lastDbError = err.message;
    console.error('❌ MongoDB connection error:', err.message);
  }
}

mongoose.connection.on('disconnected', () => {
  console.warn('⚠️ MongoDB disconnected');
});
mongoose.connection.on('error', (err) => {
  lastDbError = err.message;
  console.error('❌ MongoDB runtime error:', err.message);
});

connectToDatabase();

// Middleware: ensure DB is connected before hitting database routes
async function ensureDbConnected(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    await connectToDatabase();
  }
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      error: 'Database unavailable',
      details: lastDbError || 'MongoDB is not connected',
    });
  }
  next();
}

// 4. Animal Schema & Model
const animalSchema = new mongoose.Schema(
  {
    ownerName: { type: String, default: '' },
    contactNo: { type: String, default: '' },
    address: { type: String, default: '' },
    village: { type: String, default: '' },
    postOffice: { type: String, default: '' },
    dist: { type: String, default: '' },
    animalNo: { type: String, default: '' },
    breed: { type: String, default: '' },
    sex: { type: String, default: '' },
    dob: { type: String, default: '' },
    vaxDate: { type: String, default: '' },
    vaxName: { type: String, default: '' },
    vaxMfg: { type: String, default: '' },
    vaxExp: { type: String, default: '' },
    vaxDose: { type: String, default: '' },
    vaxRoute: { type: String, default: '' },
    vaxNextDate: { type: String, default: '' },
    vaxAdverse: { type: String, default: '' },
    vaxDoneBy: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    timestamp: { type: Number, default: Date.now },
  },
  { versionKey: false }
);

const Animal = mongoose.model('Animal', animalSchema);

// Helper: Extract Cloudinary public_id safely
function getCloudinaryPublicId(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return null;
  const parts = imageUrl.split('/upload/');
  if (parts.length !== 2) return null;
  // Strip optional version prefix like "v1712345678/"
  const withoutVersion = parts[1].replace(/^v\d+\//, '');
  const lastDot = withoutVersion.lastIndexOf('.');
  return lastDot > 0 ? withoutVersion.substring(0, lastDot) : withoutVersion;
}

// Helper: Upload image buffer to Cloudinary
function uploadBufferToCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'rad_animals',
        resource_type: 'image',
        transformation: [{ quality: 'auto', fetch_format: 'auto' }],
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result.secure_url);
      }
    );
    streamifier.createReadStream(buffer).pipe(stream);
  });
}

// --- 5. API ENDPOINTS ---

// HEALTH CHECK (Open in browser to verify Render + MongoDB + Cloudinary + Agora)
app.get('/', (req, res) => {
  res.status(200).json({ service: 'RAD Backend API', status: 'running' });
});

app.get('/api/health', async (req, res) => {
  if (mongoose.connection.readyState !== 1) {
    await connectToDatabase();
  }
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  res.status(200).json({
    status: 'ok',
    mongodb: states[mongoose.connection.readyState] || 'unknown',
    dbError: lastDbError,
    cloudinaryConfigured: Boolean(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    ),
    agoraConfigured: Boolean(
      process.env.AGORA_APP_ID && process.env.AGORA_APP_CERTIFICATE
    ),
  });
});

// GENERATE AGORA TOKEN FOR VIDEO CALLS
app.get('/api/agora/token', (req, res) => {
  const channelName = (req.query.channelName || '').toString().trim();
  if (!channelName) {
    return res.status(400).json({ error: 'channelName is required' });
  }

  const appId = (process.env.AGORA_APP_ID || '').trim();
  const appCertificate = (process.env.AGORA_APP_CERTIFICATE || '').trim();

  if (!appId || !appCertificate) {
    console.error('❌ Missing AGORA_APP_ID or AGORA_APP_CERTIFICATE');
    return res.status(500).json({
      error: 'Agora credentials (AGORA_APP_ID / AGORA_APP_CERTIFICATE) are missing on server',
    });
  }

  const role = RtcRole.PUBLISHER;
  const uid = 0;
  const expirationTimeInSeconds = 3600;
  const currentTimestamp = Math.floor(Date.now() / 1000);
  const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

  try {
    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      role,
      privilegeExpiredTs
    );
    return res.status(200).json({ token, appId });
  } catch (err) {
    console.error('❌ Error generating Agora token:', err);
    return res.status(500).json({ error: 'Failed to generate token', details: err.message });
  }
});

// CREATE: Upload Image to Cloudinary and Save Animal Record to MongoDB
app.post('/api/animals', ensureDbConnected, (req, res) => {
  upload.single('image')(req, res, async (multerErr) => {
    if (multerErr) {
      console.error('❌ Multer error:', multerErr);
      return res.status(400).json({ error: `Image upload error: ${multerErr.message}` });
    }

    try {
      let imageUrl = '';
      if (req.file && req.file.buffer) {
        if (
          !process.env.CLOUDINARY_CLOUD_NAME ||
          !process.env.CLOUDINARY_API_KEY ||
          !process.env.CLOUDINARY_API_SECRET
        ) {
          return res.status(500).json({ error: 'Cloudinary environment variables are missing on server' });
        }
        imageUrl = await uploadBufferToCloudinary(req.file.buffer);
      }

      const body = req.body || {};
      const newAnimal = new Animal({
        ownerName: body.ownerName || '',
        contactNo: body.contactNo || '',
        address: body.address || '',
        village: body.village || '',
        postOffice: body.postOffice || '',
        dist: body.dist || '',
        animalNo: body.animalNo || '',
        breed: body.breed || '',
        sex: body.sex || '',
        dob: body.dob || '',
        vaxDate: body.vaxDate || '',
        vaxName: body.vaxName || '',
        vaxMfg: body.vaxMfg || '',
        vaxExp: body.vaxExp || '',
        vaxDose: body.vaxDose || '',
        vaxRoute: body.vaxRoute || '',
        vaxNextDate: body.vaxNextDate || '',
        vaxAdverse: body.vaxAdverse || '',
        vaxDoneBy: body.vaxDoneBy || '',
        imageUrl,
        timestamp: Date.now(),
      });

      const savedAnimal = await newAnimal.save();
      return res.status(201).json(savedAnimal);
    } catch (error) {
      console.error('❌ POST /api/animals error:', error);
      return res.status(500).json({
        error: 'Failed to save record',
        details: error.message || String(error),
      });
    }
  });
});

// READ: Get All Records (Newest First)
app.get('/api/animals', ensureDbConnected, async (req, res) => {
  try {
    const animals = await Animal.find().sort({ timestamp: -1 }).lean();
    return res.status(200).json(animals);
  } catch (error) {
    console.error('❌ GET /api/animals error:', error);
    return res.status(500).json({
      error: 'Failed to fetch records',
      details: error.message || String(error),
    });
  }
});

// DELETE: Remove Record from MongoDB and Best-Effort Delete Cloudinary Image
app.delete('/api/animals/:id', ensureDbConnected, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid record ID' });
    }

    const animalRecord = await Animal.findById(id);
    if (!animalRecord) {
      return res.status(404).json({ message: 'Record not found' });
    }

    if (animalRecord.imageUrl) {
      try {
        const publicId = getCloudinaryPublicId(animalRecord.imageUrl);
        if (publicId) {
          await cloudinary.uploader.destroy(publicId);
        }
      } catch (cloudErr) {
        console.warn('⚠️ Cloudinary image delete failed (continuing DB delete):', cloudErr.message);
      }
    }

    await Animal.findByIdAndDelete(id);
    return res.status(200).json({ message: 'Record deleted' });
  } catch (error) {
    console.error('❌ DELETE /api/animals/:id error:', error);
    return res.status(500).json({
      error: 'Failed to delete record',
      details: error.message || String(error),
    });
  }
});

// 6. Start Server
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 RAD Server running on port ${PORT}`));