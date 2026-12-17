import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { Customer } from '../models/Customer';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth, signToken } from '../middleware/auth';

const router = Router();

function toAuthUser(c: any) {
  return { id: String(c._id), email: c.email, role: 'customer' as const };
}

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

    const existing = await Customer.findOne({ email: String(email).toLowerCase() });
    if (existing) return res.status(409).json({ message: 'An account with this email already exists' });

    const password_hash = await bcrypt.hash(String(password), 10);
    const customer = await Customer.create({
      first_name,
      last_name,
      email,
      phone: phone || null,
      password_hash,
    });

    const token = signToken(toAuthUser(customer));
    return res.status(201).json({ token, user: customer.toJSON() });
  })
);

router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });

    const customer = await Customer.findOne({ email: String(email).toLowerCase() });
    if (!customer) return res.status(401).json({ message: 'Invalid email or password' });
    if (customer.account_status === 'suspended') {
      return res.status(403).json({ message: 'This account is suspended. Please contact the studio.' });
    }

    const ok = await bcrypt.compare(String(password), String(customer.password_hash));
    if (!ok) return res.status(401).json({ message: 'Invalid email or password' });

    const token = signToken(toAuthUser(customer));
    return res.json({ token, user: customer.toJSON() });
  })
);

router.post('/logout', (_req, res) => {
  // JWT is stateless; client clears token.
  res.json({ ok: true });
});

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.user!.id);
    if (!customer) return res.status(404).json({ message: 'User not found' });
    return res.json(customer.toJSON());
  })
);

router.post(
  '/forgot-password',
  asyncHandler(async (req, res) => {
    const { email } = req.body ?? {};
    if (!email) return res.status(400).json({ message: 'Email is required' });
    // No email provider wired up yet. Accept request to avoid leaking account existence.
    return res.json({ ok: true, message: 'If an account exists, a reset link will be sent.' });
  })
);

router.post(
  '/reset-password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { password } = req.body ?? {};
    if (!password || String(password).length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    const customer = await Customer.findById(req.user!.id);
    if (!customer) return res.status(404).json({ message: 'User not found' });
    customer.password_hash = await bcrypt.hash(String(password), 10);
    await customer.save();
    return res.json({ ok: true });
  })
);

router.patch(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const allowed = ['first_name', 'last_name', 'phone', 'avatar_url'] as const;
    const patch: Record<string, unknown> = {};
    for (const key of allowed) {
      if (req.body?.[key] !== undefined) patch[key] = req.body[key];
    }
    const customer = await Customer.findByIdAndUpdate(req.user!.id, patch, { new: true });
    if (!customer) return res.status(404).json({ message: 'User not found' });
    return res.json(customer.toJSON());
  })
);

export default router;
