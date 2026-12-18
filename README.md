# BookMyShoot Backend (Node + TypeScript + MongoDB)

Express API using Mongoose. It serves the BookMyShoot frontend at `http://localhost:5000/api`.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.env` in this folder (copy `.env.example`) and set at least:
   - `MONGODB_URI` (paste your MongoDB connection string)
   - `JWT_SECRET` (long random string)
   - `PORT` (default 5000)
   - `CLIENT_URL` (frontend URL, default `http://localhost:5173`)
3. Start the API:
   ```bash
   npm run dev
   ```

## Admin access

Admin users are managed in the database. Use your real admin credentials to sign in.

If you need to create/update an admin manually, you can run:

```bash
npm run seed:admin
```

Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_FIRST_NAME`, and `ADMIN_LAST_NAME` in `.env` before running it.

## Notes

- Uploaded gallery images are stored locally in `uploads/` and served at `/uploads/<filename>`.
- Auth uses JWT (`Authorization: Bearer <token>`).
- API base path: `/api`.
