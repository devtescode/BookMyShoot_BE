import 'dotenv/config';
import { app } from './app';
import { connectDb } from './config/db';

const port = Number(process.env.PORT) || 5000;

async function start() {
  await connectDb();
  app.listen(port, () => {
    console.log(`BookMyShoot API running on ${port}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
