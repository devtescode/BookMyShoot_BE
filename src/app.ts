import express from 'express';
import cors, { type CorsOptions } from 'cors';
import path from 'path';
import authRoutes from './routes/auth';
import adminAuthRoutes from './routes/adminAuth';
import publicRoutes from './routes/public';
import bookingRoutes from './routes/bookings';
import paymentRoutes from './routes/payments';
import notificationRoutes from './routes/notifications';
import favouriteRoutes from './routes/favourites';
import reviewRoutes from './routes/reviews';
import specialRequestRoutes from './routes/specialRequests';
import adminRoutes from './routes/admin';
import { handleStripeWebhook } from './routes/webhooks';

export const app = express();

// Origins allowed to call the API from a browser (comma-separated CLIENT_URL + defaults).
const allowedOrigins = Array.from(new Set([
  // 'http://localhost:5173',
  // 'http://127.0.0.1:5173',
  'https://book-my-shoot-theta.vercel.app',
  ...(process.env.CLIENT_URL || '').split(',').map((s) => s.trim()).filter(Boolean),
]));

const isVercelPreview = (origin: string) => /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin);

const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // Non-browser requests (no Origin), configured origins, and Vercel previews are allowed.
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin) || isVercelPreview(origin)) {
      callback(null, origin || true);
      return;
    }
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
// Stripe webhooks must receive the exact raw body for signature verification.
app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);
app.use(express.json());
app.use('/uploads', express.static(path.resolve(process.cwd(), 'uploads')));

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.use('/api/auth', authRoutes);
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/favourites', favouriteRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/special-requests', specialRequestRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', publicRoutes); // categories, packages, gallery, testimonials, settings

// 404
app.use((_req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

// Error handler
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  if (err?.name === 'ValidationError') {
    return res.status(400).json({ message: err.message });
  }
  if (err?.code === 11000) {
    return res.status(409).json({ message: 'A record with this value already exists' });
  }
  const status = typeof err?.status === 'number' ? err.status : 500;
  res.status(status).json({ message: err?.message || 'Internal server error' });
});
