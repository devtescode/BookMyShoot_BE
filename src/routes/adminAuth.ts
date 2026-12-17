import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { Admin } from '../models/Admin';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth, requireAdmin, signToken } from '../middleware/auth';

const router = Router();

function toAuthUser(c: any) {
  return { id: String(c._id), email: c.email, role: 'admin' as const };
}

router.get(
  '/setup-status',
  asyncHandler(async (_req, res) => {
    const adminExists = await Admin.exists({});
    return res.json({ registrationOpen: !adminExists, adminExists: Boolean(adminExists) });
  })
);

router.post(
  '/register',
  asyncHandler(async (req, res) => {
    const { first_name, last_name, email, phone, password } = req.body ?? {};
    if (!first_name || !last_name || !email || !password) {
      return res.status(400).json({ message: 'first_name, last_name, email and password are required' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    const adminExists = await Admin.exists({});
    if (adminExists) {
      return res.status(403).json({ message: 'Admin registration is closed. An admin account already exists.' });
    }

    const existing = await Admin.findOne({ email: String(email).toLowerCase() });
    if (existing) return res.status(409).json({ message: 'An account with this email already exists' });

    const password_hash = await bcrypt.hash(String(password), 10);
    const admin = await Admin.create({
      first_name,
      last_name,
      email,
      phone: phone || null,
      password_hash,
      account_status: 'active',
    });

    const token = signToken(toAuthUser(admin));
    return res.status(201).json({ token, admin: admin.toJSON(), user: admin.toJSON() });
  })
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });

    const admin = await Admin.findOne({ email: String(email).toLowerCase() });
    if (!admin) return res.status(401).json({ message: 'Invalid admin credentials' });
    if (admin.account_status === 'suspended') {
      return res.status(403).json({ message: 'This admin account is suspended.' });
    }

    const ok = await bcrypt.compare(String(password), String(admin.password_hash));
    if (!ok) return res.status(401).json({ message: 'Invalid admin credentials' });

    const token = signToken(toAuthUser(admin));
    return res.json({ token, admin: admin.toJSON(), user: admin.toJSON() });
  })
);

router.post('/logout', (_req, res) => {
  res.json({ ok: true });
});

router.get(
  '/me',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const admin = await Admin.findById(req.user!.id);
    if (!admin) return res.status(404).json({ message: 'Admin not found' });
    return res.json(admin.toJSON());
  })
);

export default router;
