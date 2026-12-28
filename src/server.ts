import 'dotenv/config';
import http from 'http';
import { app } from './app';
import { connectDb } from './config/db';
import { initSocket } from './socket';

const port = Number(process.env.PORT) || 5000;

async function start() {
  await connectDb();
  const httpServer = http.createServer(app);
  initSocket(httpServer);
  httpServer.listen(port, () => {
    console.log(`BookMyShoot API running on ${port}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
