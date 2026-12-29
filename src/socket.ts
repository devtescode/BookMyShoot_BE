import type { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { SpecialRequest } from './models/SpecialRequest';
import type { AuthUser } from './middleware/auth';

interface SocketData {
  user: AuthUser;
}

let io: Server | null = null;

function allowedOrigins(): (string | RegExp)[] {
  return [
    // 'http://localhost:5173',
    // 'http://127.0.0.1:5173',
    'https://book-my-shoot-theta.vercel.app',
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/i,
    ...(process.env.CLIENT_URL || '').split(',').map((s) => s.trim()).filter(Boolean),
  ];
}

export function initSocket(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins(),
      credentials: true,
      methods: ['GET', 'POST'],
    },
  });

  io.use((socket, next) => {
    try {
      const authToken = (socket.handshake.auth as Record<string, unknown> | undefined)?.token as string | undefined;
      const header = socket.handshake.headers.authorization;
      const headerToken = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
      const token = authToken || headerToken;
      const secret = process.env.JWT_SECRET;
      if (!token || !secret) return next(new Error('Authentication required'));

      const payload = jwt.verify(token, secret) as AuthUser;
      if (!payload?.id || !payload?.role) return next(new Error('Invalid token'));
      (socket.data as SocketData).user = { id: String(payload.id), email: payload.email, role: payload.role };
      next();
    } catch {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    const user = (socket.data as SocketData).user;
    if (user.role === 'admin') {
      socket.join('admins');
    } else {
      socket.join(`customer:${user.id}`);
    }

    socket.on('special-request:join', async (requestId: string, ack?: (ok: boolean) => void) => {
      try {
        if (!requestId) return ack?.(false);
        const req = await SpecialRequest.findById(requestId).select('customer_id');
        if (!req) return ack?.(false);
        const allowed = user.role === 'admin' || String(req.customer_id) === user.id;
        if (!allowed) return ack?.(false);
        socket.join(`request:${String(req._id)}`);
        ack?.(true);
      } catch {
        ack?.(false);
      }
    });

    socket.on('special-request:leave', (requestId: string) => {
      if (requestId) socket.leave(`request:${String(requestId)}`);
    });
  });

  return io;
}

export function emitToAdmins(event: string, payload: unknown) {
  io?.to('admins').emit(event, payload);
}

export function emitToCustomer(customerId: string, event: string, payload: unknown) {
  if (!customerId) return;
  io?.to(`customer:${customerId}`).emit(event, payload);
}

export function emitToRequest(requestId: string, event: string, payload: unknown) {
  io?.to(`request:${requestId}`).emit(event, payload);
}
