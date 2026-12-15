const express = require('express');
const router = express.Router();
const notificationService = require('../Services/Notification.service');

router.post('/register-token', async (req, res) => {
  try {
    const { token, role = 'customer', mobile_number, customer_name, username, platform } = req.body;
    if (!token) {
      return res.status(400).json({ message: 'Push token is required' });
    }
    if (!['customer', 'admin'].includes(role)) {
      return res.status(400).json({ message: 'Role must be customer or admin' });
    }
    const saved = await notificationService.registerPushToken({
      token,
      role,
      mobile_number,
      customer_name,
      username,
      platform,
    });
    res.status(200).json({ message: 'Push token registered', data: saved });
  } catch (err) {
    console.error('register-token error:', err);
    res.status(500).json({ message: 'Failed to register push token', error: err.message });
  }
});

router.post('/unregister-token', async (req, res) => {
  try {
    const { token } = req.body;
    if (token) {
      await notificationService.unregisterPushToken(token);
    }
    res.status(200).json({ message: 'Push token unregistered' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to unregister token', error: err.message });
  }
});

router.get('/customer', async (req, res) => {
  try {
    const { mobile_number } = req.query;
    const notifications = await notificationService.getCustomerNotifications(mobile_number);
    res.status(200).json(notifications);
  } catch (err) {
    console.error('get customer notifications error:', err);
    res.status(500).json({ message: 'Failed to load customer notifications', error: err.message });
  }
});

router.get('/admin', async (req, res) => {
  try {
    const unreadOnly = req.query.unreadOnly === 'true';
    const result = await notificationService.getAdminNotifications({ unreadOnly });
    res.status(200).json(result);
  } catch (err) {
    console.error('get admin notifications error:', err);
    res.status(500).json({ message: 'Failed to load admin notifications', error: err.message });
  }
});

router.patch('/:id/read', async (req, res) => {
  try {
    const updated = await notificationService.markNotificationRead(req.params.id);
    if (!updated) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    res.status(200).json(updated);
  } catch (err) {
    res.status(500).json({ message: 'Failed to mark notification read', error: err.message });
  }
});

router.patch('/mark-all-read', async (req, res) => {
  try {
    const { role = 'admin', mobile_number } = req.body;
    await notificationService.markAllNotificationsRead(role, mobile_number);
    res.status(200).json({ message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to mark all notifications read', error: err.message });
  }
});

router.post('/send-custom', async (req, res) => {
  try {
    const { title, body, target_role = 'customer', mobile_number, data = {} } = req.body;
    if (!title || !body) {
      return res.status(400).json({ message: 'Notification title and message body are required' });
    }
    const result = await notificationService.sendCustomPushNotification({
      title,
      body,
      target_role,
      mobile_number,
      data,
    });
    res.status(200).json({ message: 'Notification sent', ...result });
  } catch (err) {
    console.error('send-custom notification error:', err);
    res.status(500).json({ message: 'Failed to send notification', error: err.message });
  }
});

module.exports = router;
