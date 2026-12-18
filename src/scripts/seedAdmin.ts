import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { connectDb } from '../config/db';
import { Admin } from '../models/Admin';

async function seedAdmin() {
  await connectDb();

  const email = process.env.ADMIN_EMAIL?.toLowerCase().trim();
  const password = process.env.ADMIN_PASSWORD;
  const firstName = process.env.ADMIN_FIRST_NAME?.trim() || 'Admin';
  const lastName = process.env.ADMIN_LAST_NAME?.trim() || 'User';

  if (!email || !password) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD in .env before running seed:admin');
  }

  const existingCount = await Admin.countDocuments();
  let admin = await Admin.findOne({ email });

  if (admin) {
    admin.account_status = 'active';
    admin.password_hash = await bcrypt.hash(password, 10);
    admin.first_name = firstName;
    admin.last_name = lastName;
    await admin.save();
    console.log(`Admin updated: ${email}`);
  } else if (existingCount > 0) {
    console.log('An admin already exists. Only one admin is allowed. No new admin was created.');
  } else {
    admin = await Admin.create({
      email,
      first_name: firstName,
      last_name: lastName,
      phone: null,
      avatar_url: null,
      account_status: 'active',
      password_hash: await bcrypt.hash(password, 10),
    });
    console.log(`Admin created: ${email} (id: ${admin._id})`);
  }

  process.exit(0);
}

seedAdmin().catch((err) => {
  console.error(err);
  process.exit(1);
});
