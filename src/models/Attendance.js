import mongoose from 'mongoose';
import { createTenantModelProxy } from '../config/tenantDbManager.js';

const attendanceSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: 'shop_laban_01',
      index: true,
    },
    staffId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    staffName: {
      type: String,
      required: true,
      trim: true,
    },
    date: {
      type: String, // YYYY-MM-DD
      required: true,
      trim: true,
    },
    clockIn: {
      type: Date,
      default: Date.now,
    },
    clockOut: {
      type: Date,
      default: null,
    },
    workingHours: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: ['Present', 'Late', 'Absent', 'On Leave', 'Half Day'],
      default: 'Present',
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    recordedBy: {
      type: String,
      default: 'Manager',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

attendanceSchema.index({ tenantId: 1, date: 1, staffId: 1 });
attendanceSchema.index({ tenantId: 1, createdAt: -1 });

export { attendanceSchema };
const Attendance = createTenantModelProxy('Attendance', attendanceSchema);
export default Attendance;
