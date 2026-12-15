const express = require('express');
const router = express.Router();
const multer = require('multer');
const { v2: cloudinary } = require('cloudinary');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const notificationService = require('../Services/Notification.service');
const { pool, tablesReady } = notificationService;

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'offers',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
  },
});

const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

// GET /api/offers (supports ?active=true)
router.get('/', async (req, res) => {
  try {
    await tablesReady;
    const activeOnly = req.query.active === 'true';
    const query = activeOnly
      ? 'SELECT * FROM public.offers WHERE is_active = true AND (valid_until IS NULL OR valid_until >= CURRENT_DATE) ORDER BY created_at DESC'
      : 'SELECT * FROM public.offers ORDER BY created_at DESC';
    const { rows } = await pool.query(query);
    res.status(200).json(rows);
  } catch (err) {
    console.error('Failed to fetch offers:', err);
    res.status(500).json({ message: 'Failed to fetch offers', error: err.message });
  }
});

// POST /api/offers
router.post('/', upload.single('image'), async (req, res) => {
  try {
    await tablesReady;
    const {
      title,
      description,
      notification_title,
      notification_body,
      promo_code,
      discount_text,
      valid_until,
      is_active,
      send_now,
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ message: 'Offer title is required' });
    }

    const imageUrl = req.file ? req.file.path : (req.body.image_url || null);
    const activeFlag = is_active === undefined ? true : String(is_active) === 'true' || is_active === true;

    const { rows } = await pool.query(
      `INSERT INTO public.offers
       (title, description, notification_title, notification_body, promo_code, discount_text, image_url, valid_until, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        title.trim(),
        description || null,
        notification_title || title.trim(),
        notification_body || description || null,
        promo_code || null,
        discount_text || null,
        imageUrl,
        valid_until || null,
        activeFlag,
      ]
    );

    let offer = rows[0];
    let push = null;

    if (String(send_now) === 'true' || send_now === true) {
      const notifyRes = await notificationService.sendOfferPushNotification(
        offer,
        notification_title || title.trim(),
        notification_body || description || 'Check out our new festive offer!'
      );
      offer = notifyRes.offer;
      push = notifyRes.push;
    }

    res.status(201).json({ offer, push });
  } catch (err) {
    console.error('Failed to create offer:', err);
    res.status(500).json({ message: 'Failed to create offer', error: err.message });
  }
});

// PUT /api/offers/:id
router.put('/:id', upload.single('image'), async (req, res) => {
  try {
    await tablesReady;
    const { id } = req.params;
    const {
      title,
      description,
      notification_title,
      notification_body,
      promo_code,
      discount_text,
      valid_until,
      is_active,
    } = req.body;

    const existing = await pool.query('SELECT * FROM public.offers WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    const current = existing.rows[0];
    const imageUrl = req.file ? req.file.path : (req.body.image_url !== undefined ? req.body.image_url : current.image_url);
    const activeFlag = is_active === undefined ? current.is_active : String(is_active) === 'true' || is_active === true;

    const { rows } = await pool.query(
      `UPDATE public.offers
       SET title = $1,
           description = $2,
           notification_title = $3,
           notification_body = $4,
           promo_code = $5,
           discount_text = $6,
           image_url = $7,
           valid_until = $8,
           is_active = $9
       WHERE id = $10
       RETURNING *`,
      [
        title !== undefined ? title.trim() : current.title,
        description !== undefined ? description : current.description,
        notification_title !== undefined ? notification_title : current.notification_title,
        notification_body !== undefined ? notification_body : current.notification_body,
        promo_code !== undefined ? promo_code : current.promo_code,
        discount_text !== undefined ? discount_text : current.discount_text,
        imageUrl,
        valid_until !== undefined ? (valid_until || null) : current.valid_until,
        activeFlag,
        id,
      ]
    );

    res.status(200).json(rows[0]);
  } catch (err) {
    console.error('Failed to update offer:', err);
    res.status(500).json({ message: 'Failed to update offer', error: err.message });
  }
});

// PATCH /api/offers/:id/toggle
router.patch('/:id/toggle', async (req, res) => {
  try {
    await tablesReady;
    const { id } = req.params;
    const { rows } = await pool.query(
      'UPDATE public.offers SET is_active = NOT is_active WHERE id = $1 RETURNING *',
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    res.status(200).json(rows[0]);
  } catch (err) {
    res.status(500).json({ message: 'Failed to toggle offer', error: err.message });
  }
});

// POST /api/offers/:id/notify
router.post('/:id/notify', async (req, res) => {
  try {
    await tablesReady;
    const { id } = req.params;
    const { title, body } = req.body || {};

    const existing = await pool.query('SELECT * FROM public.offers WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ message: 'Offer not found' });
    }

    const offer = existing.rows[0];
    const notifyTitle = title !== undefined && String(title).trim() ? String(title).trim() : (offer.notification_title || offer.title);
    const notifyBody = body !== undefined && String(body).trim() ? String(body).trim() : (offer.notification_body || offer.description);

    if (!notifyBody) {
      return res.status(400).json({ message: 'Please type a notification message before sending' });
    }

    const result = await notificationService.sendOfferPushNotification(offer, notifyTitle, notifyBody);
    res.status(200).json({
      message: 'Mobile notification sent successfully',
      offer: result.offer,
      push: result.push,
    });
  } catch (err) {
    console.error('Failed to send offer notification:', err);
    res.status(500).json({ message: 'Failed to send offer notification', error: err.message });
  }
});

// DELETE /api/offers/:id
router.delete('/:id', async (req, res) => {
  try {
    await tablesReady;
    const { id } = req.params;
    const result = await pool.query('DELETE FROM public.offers WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Offer not found' });
    }
    res.status(200).json({ message: 'Offer deleted successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete offer', error: err.message });
  }
});

module.exports = router;
