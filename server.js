require('dotenv').config();
const express     = require('express');
const mongoose    = require('mongoose');
const cors        = require('cors');
const path        = require('path');
const compression = require('compression');

const app = express();

// ── Performance middleware ───────────────────────────────────
app.use(compression());
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static files with 1-day cache
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d', etag: true,
}));

// ── Routes ───────────────────────────────────────────────────
app.use('/api/auth',     require('./routes/auth'));
app.use('/api/orphans',  require('./routes/orphans'));
app.use('/api/schools',  require('./routes/schools'));
app.use('/api/sponsors', require('./routes/sponsors'));
app.use('/api/users',    require('./routes/users'));
app.use('/api/kv',       require('./routes/kv'));

// ── Health + cache stats (for monitoring) ───────────────────
app.get('/api/health', (req, res) => {
  const cache     = require('./lib/cache');
  const writeQueue= require('./lib/writeQueue');
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    cache:  cache.stats(),
    queue:  writeQueue.status(),
    memory: process.memoryUsage().heapUsed,
  });
});

// ── SPA fallback ─────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── MongoDB ──────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

mongoose.connect(process.env.MONGODB_URI, {
  maxPoolSize:               10,   // 10 parallel connections
  minPoolSize:                2,   // keep 2 warm always
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS:         45000,
  heartbeatFrequencyMS:    10000,
})
.then(async () => {
  console.log('✅ MongoDB connected');

  // Ensure all indexes are created (runs once, skipped if already exist)
  const Orphan = require('./models/Orphan');
  await Orphan.syncIndexes();
  console.log('✅ Orphan indexes synced');

  // Seed default users on first run
  const User  = require('./models/User');
  const count = await User.countDocuments();
  if (count === 0) {
    await User.create([
      { username: 'admin',  password: 'admin123',  fullName: 'System Administrator', role: 'admin'  },
      { username: 'editor', password: 'edit123',   fullName: 'Data Editor',          role: 'editor' },
      { username: 'viewer', password: 'view123',   fullName: 'Read-Only Viewer',     role: 'viewer' },
    ]);
    console.log('✅ Default users seeded — admin/admin123');
  }

  app.listen(PORT, () => console.log(`🚀 Server on port ${PORT}`));
})
.catch(err => {
  console.error('❌ MongoDB error:', err.message);
  process.exit(1);
});
