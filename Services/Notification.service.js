const { Pool } = require('pg');
const axios = require('axios');
require('dotenv').config();

const pool = new Pool({
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  host: process.env.PGHOST,
  port: process.env.PGPORT,
  database: process.env.PGDATABASE,
});

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

const normalizeMobile = (mobile) => {
  if (!mobile) return null;
  const digits = String(mobile).replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits || null;
};

const ensureTables = async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.push_tokens (
        id SERIAL PRIMARY KEY,
        token TEXT UNIQUE NOT NULL,
        role VARCHAR(20) NOT NULL CHECK (role IN ('customer', 'admin')),
        mobile_number VARCHAR(20),
        customer_name VARCHAR(150),
        username VARCHAR(150),
        platform VARCHAR(30),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_push_tokens_role ON public.push_tokens(role);
      CREATE INDEX IF NOT EXISTS idx_push_tokens_mobile ON public.push_tokens(mobile_number);

      CREATE TABLE IF NOT EXISTS public.offers (
        id SERIAL PRIMARY KEY,
        title VARCHAR(200) NOT NULL,
        description TEXT,
        notification_title VARCHAR(200),
        notification_body TEXT,
        promo_code VARCHAR(50),
        discount_text VARCHAR(100),
        image_url TEXT,
        valid_until DATE,
        is_active BOOLEAN DEFAULT true,
        notification_sent BOOLEAN DEFAULT false,
        last_notified_at TIMESTAMPTZ,
        sent_count INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS public.notifications (
        id SERIAL PRIMARY KEY,
        target_role VARCHAR(20) NOT NULL CHECK (target_role IN ('customer', 'admin')),
        target_mobile VARCHAR(20),
        type VARCHAR(50) NOT NULL,
        title VARCHAR(200) NOT NULL,
        body TEXT NOT NULL,
        data JSONB DEFAULT '{}'::jsonb,
        is_read BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_role_mobile ON public.notifications(target_role, target_mobile, created_at DESC);
    `);
  } catch (err) {
    console.error('Failed to ensure notification/offer tables:', err.message);
  }
};

const tablesReady = ensureTables();

const isExpoPushToken = (token) =>
  typeof token === 'string' &&
  (token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken['));

const sendExpoPushMessages = async (tokens, { title, body, data = {}, channelId = 'default' }) => {
  const validTokens = [...new Set(tokens.filter(isExpoPushToken))];
  if (validTokens.length === 0) {
    return { attempted: 0, sent: 0 };
  }

  const messages = validTokens.map((to) => ({
    to,
    sound: 'default',
    title,
    body,
    data,
    priority: 'high',
    ttl: 86400,
    channelId,
  }));

  let sentCount = 0;
  const chunkSize = 100;
  for (let i = 0; i < messages.length; i += chunkSize) {
    const chunk = messages.slice(i, i + chunkSize);
    try {
      const response = await axios.post(EXPO_PUSH_URL, chunk, {
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      });
      const tickets = response.data?.data || [];
      tickets.forEach((t, idx) => {
        if (t.status === 'ok') {
          sentCount++;
        } else if (t.details?.error === 'DeviceNotRegistered' && chunk[idx]?.to) {
          pool.query('DELETE FROM public.push_tokens WHERE token = $1', [chunk[idx].to]).catch(() => {});
        }
      });
    } catch (err) {
      console.error('Expo push send error:', err.response?.data || err.message);
    }
  }

  return { attempted: validTokens.length, sent: sentCount };
};

const insertNotification = async ({ targetRole, targetMobile = null, type, title, body, data = {} }) => {
  await tablesReady;
  const result = await pool.query(
    `INSERT INTO public.notifications (target_role, target_mobile, type, title, body, data)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [targetRole, targetMobile, type, title, body, JSON.stringify(data)]
  );
  return result.rows[0];
};

const getTokensForRole = async (role, mobileNumber = null) => {
  await tablesReady;
  if (mobileNumber) {
    const norm = normalizeMobile(mobileNumber);
    if (!norm) return [];
    const result = await pool.query(
      'SELECT token FROM public.push_tokens WHERE role = $1 AND mobile_number = $2',
      [role, norm]
    );
    return result.rows.map((r) => r.token);
  }
  const result = await pool.query('SELECT token FROM public.push_tokens WHERE role = $1', [role]);
  return result.rows.map((r) => r.token);
};

exports.pool = pool;
exports.tablesReady = tablesReady;
exports.normalizeMobile = normalizeMobile;

exports.registerPushToken = async ({ token, role, mobile_number, customer_name, username, platform }) => {
  await tablesReady;
  const normMobile = normalizeMobile(mobile_number);
  const result = await pool.query(
    `INSERT INTO public.push_tokens (token, role, mobile_number, customer_name, username, platform, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (token) DO UPDATE SET
       role = EXCLUDED.role,
       mobile_number = COALESCE(EXCLUDED.mobile_number, public.push_tokens.mobile_number),
       customer_name = COALESCE(EXCLUDED.customer_name, public.push_tokens.customer_name),
       username = COALESCE(EXCLUDED.username, public.push_tokens.username),
       platform = COALESCE(EXCLUDED.platform, public.push_tokens.platform),
       updated_at = NOW()
     RETURNING *`,
    [token, role, normMobile, customer_name || null, username || null, platform || null]
  );
  return result.rows[0];
};

exports.unregisterPushToken = async (token) => {
  await tablesReady;
  await pool.query('DELETE FROM public.push_tokens WHERE token = $1', [token]);
};

exports.notifyCustomerBookingConfirmed = async ({ order_id, customer_name, mobile_number, total }) => {
  try {
    const normMobile = normalizeMobile(mobile_number);
    const title = `Booking Confirmed: ${order_id}`;
    const body = `Hi ${customer_name || 'Customer'}, your order ${order_id} (Rs.${Number(total || 0).toFixed(2)}) has been confirmed! Track your order status anytime in the app.`;
    const data = { type: 'booking_confirmed', order_id, status: 'booked', total };

    if (normMobile) {
      await insertNotification({
        targetRole: 'customer',
        targetMobile: normMobile,
        type: 'booking_confirmed',
        title,
        body,
        data,
      });
      const tokens = await getTokensForRole('customer', normMobile);
      await sendExpoPushMessages(tokens, { title, body, data, channelId: 'orders' });
    }
  } catch (err) {
    console.error('notifyCustomerBookingConfirmed error:', err.message);
  }
};

exports.notifyCustomerTrackingUpdate = async (booking, status, transportData = null) => {
  try {
    const normMobile = normalizeMobile(booking?.mobile_number);
    if (!normMobile) return;

    const orderId = booking.order_id;
    const statusLabels = {
      booked: 'Booking Confirmed',
      paid: 'Payment Confirmed',
      packed: 'Order Packed',
      dispatched: 'Order Dispatched',
      delivered: 'Order Delivered',
    };

    const statusLabel = statusLabels[status] || `Status: ${status}`;
    let body = `Your order ${orderId} is now ${status.toUpperCase()}.`;
    if (status === 'paid' && booking.amount_paid) {
      body = `Payment of Rs.${Number(booking.amount_paid).toFixed(2)} received for order ${orderId}. We will pack your order soon!`;
    } else if (status === 'packed') {
      body = `Great news! Your order ${orderId} has been packed and is getting ready for dispatch.`;
    } else if (status === 'dispatched') {
      const lrPart = transportData?.lr_number ? ` LR No: ${transportData.lr_number}` : '';
      const transPart = transportData?.transport_name ? ` via ${transportData.transport_name}` : '';
      body = `Your order ${orderId} has been dispatched${transPart}.${lrPart}`.trim();
    } else if (status === 'delivered') {
      body = `Your order ${orderId} has been delivered! Thank you for choosing Madhu Nisha Crackers.`;
    }

    const title = `${statusLabel} - ${orderId}`;
    const data = {
      type: 'tracking_update',
      order_id: orderId,
      status,
      transport: transportData || null,
    };

    await insertNotification({
      targetRole: 'customer',
      targetMobile: normMobile,
      type: 'tracking_update',
      title,
      body,
      data,
    });

    const tokens = await getTokensForRole('customer', normMobile);
    await sendExpoPushMessages(tokens, { title, body, data, channelId: 'orders' });
  } catch (err) {
    console.error('notifyCustomerTrackingUpdate error:', err.message);
  }
};

exports.notifyAdminsNewBooking = async ({ order_id, customer_name, mobile_number, total, district, state }) => {
  try {
    const title = `New Booking: ${order_id}`;
    const location = [district, state].filter(Boolean).join(', ');
    const body = `${customer_name || 'Customer'} (${mobile_number || 'N/A'}) placed order ${order_id} for Rs.${Number(total || 0).toFixed(2)}${location ? ` from ${location}` : ''}.`;
    const data = {
      type: 'new_booking',
      order_id,
      customer_name,
      mobile_number,
      total,
      district,
      state,
      status: 'booked',
    };

    await insertNotification({
      targetRole: 'admin',
      targetMobile: null,
      type: 'new_booking',
      title,
      body,
      data,
    });

    const tokens = await getTokensForRole('admin');
    await sendExpoPushMessages(tokens, { title, body, data, channelId: 'admin_bookings' });
  } catch (err) {
    console.error('notifyAdminsNewBooking error:', err.message);
  }
};

exports.sendOfferPushNotification = async (offer, customTitle = null, customBody = null) => {
  await tablesReady;
  const title = (customTitle || offer.notification_title || offer.title || 'Special Offer!').trim();
  const body = (customBody || offer.notification_body || offer.description || 'Check out our latest festive offer!').trim();
  const data = {
    type: 'offer',
    offer_id: offer.id,
    promo_code: offer.promo_code || null,
    discount_text: offer.discount_text || null,
  };

  await insertNotification({
    targetRole: 'customer',
    targetMobile: null,
    type: 'offer',
    title,
    body,
    data,
  });

  const tokens = await getTokensForRole('customer');
  const pushResult = await sendExpoPushMessages(tokens, { title, body, data, channelId: 'offers' });

  const updated = await pool.query(
    `UPDATE public.offers
     SET notification_title = $1,
         notification_body = $2,
         notification_sent = true,
         last_notified_at = NOW(),
         sent_count = COALESCE(sent_count, 0) + 1
     WHERE id = $3
     RETURNING *`,
    [title, body, offer.id]
  );

  return {
    offer: updated.rows[0],
    push: pushResult,
  };
};

exports.sendCustomPushNotification = async ({ title, body, target_role = 'customer', mobile_number = null, data = {} }) => {
  await tablesReady;
  const normMobile = normalizeMobile(mobile_number);
  const notification = await insertNotification({
    targetRole: target_role,
    targetMobile: target_role === 'customer' ? normMobile : null,
    type: data.type || 'offer',
    title,
    body,
    data,
  });

  const tokens = await getTokensForRole(target_role, normMobile);
  const push = await sendExpoPushMessages(tokens, { title, body, data });
  return { notification, push };
};

exports.getCustomerNotifications = async (mobileNumber) => {
  await tablesReady;
  const normMobile = normalizeMobile(mobileNumber);
  if (normMobile) {
    const result = await pool.query(
      `SELECT * FROM public.notifications
       WHERE target_role = 'customer' AND (target_mobile = $1 OR target_mobile IS NULL)
       ORDER BY created_at DESC
       LIMIT 100`,
      [normMobile]
    );
    return result.rows;
  }
  const result = await pool.query(
    `SELECT * FROM public.notifications
     WHERE target_role = 'customer' AND target_mobile IS NULL
     ORDER BY created_at DESC
     LIMIT 100`
  );
  return result.rows;
};

exports.getAdminNotifications = async ({ unreadOnly = false } = {}) => {
  await tablesReady;
  const existsFilter = `(data->>'order_id' IS NULL OR EXISTS (SELECT 1 FROM public.bookings b WHERE b.order_id = data->>'order_id'))`;
  const where = unreadOnly
    ? `target_role = 'admin' AND is_read = false AND ${existsFilter}`
    : `target_role = 'admin' AND ${existsFilter}`;
  const [listRes, countRes] = await Promise.all([
    pool.query(`SELECT * FROM public.notifications WHERE ${where} ORDER BY created_at DESC LIMIT 100`),
    pool.query(
      `SELECT COUNT(*)::int AS unread_count FROM public.notifications WHERE target_role = 'admin' AND is_read = false AND ${existsFilter}`
    ),
  ]);
  return {
    notifications: listRes.rows,
    unread_count: countRes.rows[0]?.unread_count || 0,
  };
};

exports.markNotificationRead = async (id) => {
  await tablesReady;
  const result = await pool.query(
    'UPDATE public.notifications SET is_read = true WHERE id = $1 RETURNING *',
    [id]
  );
  return result.rows[0];
};

exports.markAllNotificationsRead = async (role, mobileNumber = null) => {
  await tablesReady;
  if (role === 'admin') {
    await pool.query("UPDATE public.notifications SET is_read = true WHERE target_role = 'admin' AND is_read = false");
    return;
  }
  const normMobile = normalizeMobile(mobileNumber);
  if (normMobile) {
    await pool.query(
      "UPDATE public.notifications SET is_read = true WHERE target_role = 'customer' AND (target_mobile = $1 OR target_mobile IS NULL) AND is_read = false",
      [normMobile]
    );
  }
};
