import dotenv from 'dotenv';
dotenv.config({ path: 'backend/.env' });
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';

async function performBackup() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('[BACKUP ERROR] MONGODB_URI is not set in environment.');
    process.exit(1);
  }

  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    console.log(`[BACKUP] Connected to MongoDB database: ${mongoose.connection.name}`);

    const backupDir = path.resolve('backend/backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFilePath = path.join(backupDir, `backup_pre_multitenant_${timestamp}.json`);

    const collections = await mongoose.connection.db.listCollections().toArray();
    const backupData = {
      timestamp: new Date().toISOString(),
      database: mongoose.connection.name,
      collections: {},
      recordCounts: {},
    };

    for (const c of collections) {
      const docs = await mongoose.connection.db.collection(c.name).find({}).toArray();
      backupData.collections[c.name] = docs;
      backupData.recordCounts[c.name] = docs.length;
    }

    fs.writeFileSync(backupFilePath, JSON.stringify(backupData, null, 2), 'utf-8');
    const fileStats = fs.statSync(backupFilePath);

    console.log(`[BACKUP SUCCESS] Pre-implementation snapshot created:`);
    console.log(`  File: ${backupFilePath}`);
    console.log(`  Size: ${(fileStats.size / 1024).toFixed(2)} KB`);
    console.log(`  Record Counts:`, JSON.stringify(backupData.recordCounts, null, 2));

    await mongoose.disconnect();
    return backupData.recordCounts;
  } catch (err) {
    console.error('[BACKUP FAILED]:', err.message);
    process.exit(1);
  }
}

performBackup();
