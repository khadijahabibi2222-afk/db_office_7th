const router     = require('express').Router();
const Orphan     = require('../models/Orphan');
const auth       = require('../middleware/auth');
const cache      = require('../lib/cache');
const writeQueue = require('../lib/writeQueue');

const CACHE_KEY = 'orphans:list';
const CACHE_TTL = 30; // seconds — short TTL ensures near-real-time accuracy

// ════════════════════════════════════════════════════════════
// GET /orphans  — cached, no photo blobs
// ════════════════════════════════════════════════════════════
router.get('/', auth, async (req, res) => {
  try {
    // 1. Try cache first
    const cached = await cache.get(CACHE_KEY);
    if (cached) return res.json(cached);

    // 2. DB query — exclude heavy photoFull, use lean() for raw JS objects (2x faster)
    const orphans = await Orphan.find({}, Orphan.PROJ.LIST).lean();

    // 3. Cache result
    await cache.set(CACHE_KEY, orphans, CACHE_TTL);

    res.json(orphans);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════
// GET /orphans/:id  — single record WITH full photo
// ════════════════════════════════════════════════════════════
router.get('/:id', auth, async (req, res) => {
  try {
    const cacheKey = 'orphan:' + req.params.id;
    const cached   = await cache.get(cacheKey);
    if (cached) return res.json(cached);

    // select('+photoFull') explicitly pulls the excluded field
    const o = await Orphan.findOne({ id: req.params.id }).select('+photoFull').lean();
    if (!o) return res.status(404).json({ error: 'Not found' });

    // Merge photoFull into photo.full so frontend gets one consistent shape
    if (o.photoFull) {
      o.photo = { ...(typeof o.photo === 'object' ? o.photo : {}), full: o.photoFull };
      delete o.photoFull;
    }

    await cache.set(cacheKey, o, CACHE_TTL);
    res.json(o);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════
// POST /orphans  — create single record
// Responds IMMEDIATELY, queues actual DB write
// ════════════════════════════════════════════════════════════
router.post('/', auth, (req, res) => {
  const doc = _splitPhoto(req.body);
  if (!doc.id) return res.status(400).json({ error: 'id required' });

  // Invalidate cache now (before write so stale data is gone)
  cache.del(CACHE_KEY);
  cache.del('orphan:' + doc.id);

  // Respond immediately — UI is already updated on client side
  res.json({ ok: true, id: doc.id, queued: true });

  // Queue the DB write (non-blocking)
  writeQueue.push('orphan:' + doc.id, async () => {
    await Orphan.updateOne(
      { id: doc.id },
      { $set: { ...doc, updatedAt: new Date() } },
      { upsert: true }
    );
  });
});

// ════════════════════════════════════════════════════════════
// PUT /orphans/:id  — update single record (same pattern)
// ════════════════════════════════════════════════════════════
router.put('/:id', auth, (req, res) => {
  const doc = _splitPhoto(req.body);
  const id  = req.params.id;

  cache.del(CACHE_KEY);
  cache.del('orphan:' + id);

  res.json({ ok: true, id, queued: true });

  writeQueue.push('orphan:' + id, async () => {
    await Orphan.updateOne(
      { id },
      { $set: { ...doc, updatedAt: new Date() } },
      { upsert: true }
    );
  });
});

// ════════════════════════════════════════════════════════════
// PUT /orphans  — bulk replace (legacy / initial import)
// This one DOES wait — it's only used during full sync/import
// ════════════════════════════════════════════════════════════
router.put('/', auth, async (req, res) => {
  try {
    const list = req.body;
    if (!Array.isArray(list)) return res.status(400).json({ error: 'Array expected' });

    // Build bulkWrite ops — all docs in one MongoDB round-trip
    const ops = list.map(o => {
      const doc = _splitPhoto(o);
      return {
        updateOne: {
          filter: { id: doc.id },
          update: { $set: { ...doc, updatedAt: new Date() } },
          upsert: true,
        },
      };
    });

    if (ops.length) await Orphan.bulkWrite(ops, { ordered: false });

    // Hard delete records removed on client (real delete, not soft delete)
    const ids = list.map(o => o.id).filter(Boolean);
    if (ids.length) {
      await Orphan.deleteMany({ id: { $nin: ids } });
    }

    // Flush all orphan cache entries
    await cache.delPattern('orphan*');

    res.json({ ok: true, count: list.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════
// DELETE /orphans/:id  — hard delete (immediate + queued)
// ════════════════════════════════════════════════════════════
router.delete('/:id', auth, (req, res) => {
  const id = req.params.id;

  cache.del(CACHE_KEY);
  cache.del('orphan:' + id);

  res.json({ ok: true });

  writeQueue.push('delete:orphan:' + id, async () => {
    await Orphan.deleteOne({ id });
  });
});

// ════════════════════════════════════════════════════════════
// GET /orphans/report/stats  — lightweight aggregation for dashboard
// Uses STATS projection (no text fields, no photos)
// ════════════════════════════════════════════════════════════
router.get('/report/stats', auth, async (req, res) => {
  try {
    const cacheKey = 'orphans:stats';
    const cached   = await cache.get(cacheKey);
    if (cached) return res.json(cached);

    // Single query, minimal fields — very fast with indexes
    const data = await Orphan.find({}, Orphan.PROJ.STATS).lean();

    const stats = {
      total:       data.length,
      active:      data.filter(o => o.isActive !== false).length,
      inactive:    data.filter(o => o.isActive === false).length,
      healthy:     data.filter(o => o.status === 'Healthy').length,
      disabled:    data.filter(o => o.status === 'Disabled').length,
      chronic:     data.filter(o => o.status === 'Chronic').length,
      orphan:      data.filter(o => (o.studenttype||'orphan') === 'orphan').length,
      needy:       data.filter(o => o.studenttype === 'needy').length,
      inSchool:    data.filter(o => o.goesSchool && o.school).length,
      veryWorthy:  data.filter(o => o.priority === 'very_worthy').length,
    };

    await cache.set(cacheKey, stats, CACHE_TTL);
    res.json(stats);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════
// GET /orphans/search?q=text  — full-text search via MongoDB text index
// Much faster than regex scan on large collections
// ════════════════════════════════════════════════════════════
router.get('/search', auth, async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (!q) return res.json([]);

    const results = await Orphan.find(
      { $text: { $search: q } },
      { ...Orphan.PROJ.TABLE, score: { $meta: 'textScore' } }
    )
    .sort({ score: { $meta: 'textScore' } })   // most relevant first
    .limit(50)
    .lean();

    res.json(results);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════
// Helper: separate full photo from document before saving.
// Full base64 → photoFull field (excluded from list reads).
// Only small thumb stays in `photo` → fast list queries.
// ════════════════════════════════════════════════════════════
function _splitPhoto(doc) {
  const d = { ...doc };
  if (d.photo && typeof d.photo === 'object' && d.photo.full) {
    d.photoFull = d.photo.full;
    d.photo     = { thumb: d.photo.thumb || null, hasFullInDB: true };
  } else if (typeof d.photo === 'string' && d.photo.length > 5000) {
    d.photoFull = d.photo;
    d.photo     = { hasFullInDB: true };
  }
  return d;
}

module.exports = router;
