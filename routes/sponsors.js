const router     = require('express').Router();
const Sponsor    = require('../models/Sponsor');
const auth       = require('../middleware/auth');
const cache      = require('../lib/cache');
const writeQueue = require('../lib/writeQueue');

router.get('/', auth, async (req, res) => {
  try {
    const cached = await cache.get('sponsors:list');
    if (cached) return res.json(cached);
    const data = await Sponsor.find({}, { __v: 0 }).lean();
    await cache.set('sponsors:list', data, 60);
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', auth, async (req, res) => {
  try {
    const s = await Sponsor.findOne({ id: req.params.id }).lean();
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', auth, (req, res) => {
  const doc = req.body;
  if (!doc.id) return res.status(400).json({ error: 'id required' });
  cache.del('sponsors:list');
  res.json({ ok: true, id: doc.id, queued: true });
  writeQueue.push('sponsor:' + doc.id, async () => {
    await Sponsor.updateOne({ id: doc.id }, { $set: doc }, { upsert: true });
  });
});

router.put('/:id', auth, (req, res) => {
  const id = req.params.id;
  cache.del('sponsors:list');
  res.json({ ok: true, queued: true });
  writeQueue.push('sponsor:' + id, async () => {
    await Sponsor.updateOne(
      { id },
      { $set: { ...req.body, updatedAt: new Date() } },
      { upsert: true }
    );
  });
});

router.put('/', auth, async (req, res) => {
  try {
    const list = req.body;
    if (!Array.isArray(list)) return res.status(400).json({ error: 'Array expected' });
    const ops = list.map(s => ({
      updateOne: { filter: { id: s.id }, update: { $set: s }, upsert: true }
    }));
    if (ops.length) await Sponsor.bulkWrite(ops, { ordered: false });
    const ids = list.map(s => s.id).filter(Boolean);
    if (ids.length) await Sponsor.deleteMany({ id: { $nin: ids } });
    cache.del('sponsors:list');
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id', auth, (req, res) => {
  const id = req.params.id;
  cache.del('sponsors:list');
  res.json({ ok: true });
  writeQueue.push('delete:sponsor:' + id, async () => {
    await Sponsor.deleteOne({ id });
  });
});

module.exports = router;
