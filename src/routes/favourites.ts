import { Router } from 'express';
import { Favourite } from '../models/Favourite';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth } from '../middleware/auth';

const router = Router();

router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await Favourite.find({ customer_id: req.user!.id }).populate('packages');
    res.json(items);
  })
);

router.post(
  '/toggle',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { packageId, favourited } = req.body ?? {};
    if (!packageId) return res.status(400).json({ message: 'packageId is required' });

    if (favourited) {
      await Favourite.deleteOne({ customer_id: req.user!.id, package_id: packageId });
      return res.json({ favourited: false });
    }

    await Favourite.updateOne(
      { customer_id: req.user!.id, package_id: packageId },
      { $setOnInsert: { customer_id: req.user!.id, package_id: packageId } },
      { upsert: true }
    );
    return res.json({ favourited: true });
  })
);

export default router;
