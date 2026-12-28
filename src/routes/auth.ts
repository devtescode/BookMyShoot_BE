import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { Customer } from '../models/Customer';
import { asyncHandler } from '../utils/asyncHandler';
import { requireAuth, signToken } from '../middleware/auth';
import { uploadImageBuffer, deleteCloudinaryImage, extractCloudinaryPublicId } from '../utils/cloudinary';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image uploads are allowed'));
    }
    cb(null, true);
  },
});

function toAuthUser(c: any) {
  return { id: String(c._id), email: c.email, role: 'customer' as const };
}

function sanitizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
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
  upload.single('avatar'),
  asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.user!.id);
    if (!customer) return res.status(404).json({ message: 'User not found' });

    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};

    if (body.first_name !== undefined) patch.first_name = String(body.first_name).trim();
    if (body.last_name !== undefined) patch.last_name = String(body.last_name).trim();
    if (body.phone !== undefined) {
      const phone = sanitizeText(body.phone);
      patch.phone = phone;
    }
    if (body.billing_country !== undefined) {
      const rawCountry = body.billing_country === null ? '' : String(body.billing_country).trim();
      if (rawCountry === '') {
        patch.billing_country = null;
      } else if (/^[A-Za-z]{2}$/.test(rawCountry)) {
        patch.billing_country = rawCountry.toUpperCase();
      } else {
        return res.status(400).json({ message: 'billing_country must be a two-letter ISO country code (for example, GB)' });
      }
    }

    // Explicit avatar removal (JSON or form field).
    const removeAvatar = body.remove_avatar === true || body.remove_avatar === 'true';
    const avatarUrlProvided = Object.prototype.hasOwnProperty.call(body, 'avatar_url');
    const avatarUrlValue = avatarUrlProvided ? sanitizeText(body.avatar_url) : undefined;

    const file = req.file;
    let newPublicId: string | null = null;
    let oldPublicIdToDelete: string | null = null;

    if (file) {
      const uploaded = await uploadImageBuffer(file.buffer, {
        folder: 'bookmyshoot/avatars',
        filename: file.originalname,
      });
      newPublicId = uploaded.publicId;
      patch.avatar_url = uploaded.url;
      patch.avatar_public_id = uploaded.publicId;
      oldPublicIdToDelete = (customer as any).avatar_public_id || extractCloudinaryPublicId(customer.avatar_url);
    } else if (removeAvatar || (avatarUrlProvided && avatarUrlValue === null)) {
      // Only clear if there is something to clear.
      oldPublicIdToDelete = (customer as any).avatar_public_id || extractCloudinaryPublicId(customer.avatar_url);
      patch.avatar_url = null;
      patch.avatar_public_id = null;
    } else if (avatarUrlProvided && avatarUrlValue) {
      // Backward-compatible manual URL update. Do NOT delete old Cloudinary asset automatically
      // because the URL may not be a Cloudinary asset we own; only clear public_id reference.
      patch.avatar_url = avatarUrlValue;
      patch.avatar_public_id = null;
    }

    const updated = await Customer.findByIdAndUpdate(req.user!.id, patch, { new: true, runValidators: true });
    if (!updated) return res.status(404).json({ message: 'User not found' });

    // Delete previous Cloudinary avatar only after the profile update succeeds.
    if (oldPublicIdToDelete && oldPublicIdToDelete !== newPublicId) {
      await deleteCloudinaryImage(oldPublicIdToDelete);
    }

    return res.json(updated.toJSON());
  })
);

router.post(
  '/profile/avatar',
  requireAuth,
  upload.single('image'),
  asyncHandler(async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'Profile image is required' });

    const customer = await Customer.findById(req.user!.id);
    if (!customer) return res.status(404).json({ message: 'User not found' });

    const oldPublicId = (customer as any).avatar_public_id || extractCloudinaryPublicId(customer.avatar_url);
    const uploaded = await uploadImageBuffer(req.file.buffer, {
      folder: 'bookmyshoot/avatars',
      filename: req.file.originalname,
    });

    const updated = await Customer.findByIdAndUpdate(
      req.user!.id,
      { $set: { avatar_url: uploaded.url, avatar_public_id: uploaded.publicId } },
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: 'User not found' });

    // Delete previous Cloudinary avatar only after the new avatar is saved successfully.
    if (oldPublicId && oldPublicId !== uploaded.publicId) {
      await deleteCloudinaryImage(oldPublicId);
    }

    return res.json(updated.toJSON());
  })
);

router.delete(
  '/profile/avatar',
  requireAuth,
  asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.user!.id);
    if (!customer) return res.status(404).json({ message: 'User not found' });

    const oldPublicId = (customer as any).avatar_public_id || extractCloudinaryPublicId(customer.avatar_url);

    const updated = await Customer.findByIdAndUpdate(
      req.user!.id,
      { $set: { avatar_url: null, avatar_public_id: null } },
      { new: true, runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: 'User not found' });

    if (oldPublicId) {
      await deleteCloudinaryImage(oldPublicId);
    }

    return res.json(updated.toJSON());
  })
);

export default router;
