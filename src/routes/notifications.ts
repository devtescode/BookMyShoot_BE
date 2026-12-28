import { Router } from 'express';
import { Notification } from '../models/Notification';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';
import { emitToCustomer } from '../socket';

const router = Router();

function normalize(n: any) {
  const obj = typeof n.toJSON === 'function' ? n.toJSON() : n;
  const readFlag = Boolean(obj.is_read || obj.read);
  return { ...obj, read: readFlag, is_read: readFlag };
}

router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Notification.find({ customer_id: req.user!.id }).sort({ created_at: -1 }).limit(100);
    res.json(items.map(normalize));
  })
);

router.patch(
  '/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    await Notification.updateMany({ customer_id: req.user!.id }, { $set: { is_read: true, read: true } });
    emitToCustomer(String(req.user!.id), 'customer:notifications:changed', { type: 'read-all' });
    res.json({ ok: true });
  })
);

router.patch(
  '/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isRead = typeof req.body?.is_read === 'boolean' ? req.body.is_read : true;
    const item = await Notification.findOneAndUpdate(
      { _id: req.params.id, customer_id: req.user!.id },
      { $set: { is_read: isRead, read: isRead } },
      { new: true }
    );
    if (!item) return res.status(404).json({ message: 'Notification not found' });
    emitToCustomer(String(req.user!.id), 'customer:notifications:changed', { type: 'read', id: String(item._id), is_read: isRead });
    res.json(normalize(item));
  })
);

export default router;
