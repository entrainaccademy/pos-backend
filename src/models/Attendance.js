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
    userId: {
      type: String,
      default: '',
      trim: true,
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
    role: {
      type: String,
      default: 'cashier',
      trim: true,
      lowercase: true,
    },
    sessionId: {
      type: String,
      default: '',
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
    workingMinutes: {
      type: Number,
      default: 0,
    },
    workingHours: {
      type: Number,
      default: 0,
    },
    shiftStatus: {
      type: String,
      enum: ['Checked In', 'Checked Out'],
      default: 'Checked In',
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
export const memoryAttendance = [];
const Attendance = createTenantModelProxy('Attendance', attendanceSchema);
export default Attendance;
