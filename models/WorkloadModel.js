const pool = require('../configs/db');

/**
 * Workload blocks that are not classes ("Non-Class": research, extension and
 * the like): time the instructor is committed to, so consultations still
 * cannot be booked over it, but nothing a student attends, a dean takes
 * attendance for, or a make-up class replaces.
 *
 * 'Extension' and 'Research' were briefly types of their own; they are kept
 * here so any block saved that way is still treated as non-class.
 */
const NON_CLASS_TYPE = 'Non-Class';
const ACTIVITY_TYPES = [NON_CLASS_TYPE, 'Extension', 'Research'];

const WorkloadModel = {

  NON_CLASS_TYPE,
  ACTIVITY_TYPES,

  /**
   * Find teaching workload that overlaps a proposed consultation range.
   * Workload stores 30-minute slot indices (7:00 AM = 14). The caller supplies
   * the same slot-index range so this remains an exact half-open overlap:
   * touching at startSlot/endSlot is allowed, overlapping is not.
   */
  async findConflict(instructorId, day, startSlot, endSlot, conn = pool) {
    const [[row]] = await conn.query(
      `SELECT wb.start_slot, wb.end_slot,
              ws.subject_code, ws.subject_name
         FROM workload_blocks wb
         JOIN workload_subjects ws ON wb.subject_id = ws.id
         JOIN users u ON wb.instructor_id = u.id
        WHERE u.public_id = ?
          AND wb.day_of_week = ?
          AND wb.start_slot < ?
          AND wb.end_slot > ?
        ORDER BY wb.start_slot
        LIMIT 1`,
      [instructorId, day, endSlot, startSlot]
    );
    return row || null;
  },

  async getSubjectsByInstructor(instructorId) {
    const [rows] = await pool.query(
      `SELECT ws.* FROM workload_subjects ws
         JOIN users u ON ws.instructor_id = u.id
         WHERE u.public_id = ?
         ORDER BY ws.subject_code`,
      [instructorId]
    );
    return rows;
  },

  async getBlocksByInstructor(instructorId) {
    const [rows] = await pool.query(
        `SELECT wb.*, ws.subject_code, ws.subject_name, r.room_number
         FROM workload_blocks wb
         JOIN workload_subjects ws ON wb.subject_id = ws.id
         JOIN users u ON wb.instructor_id = u.id
         LEFT JOIN rooms r ON wb.room_id = r.id
         WHERE u.public_id = ?
         ORDER BY wb.day_of_week, wb.start_slot`,
        [instructorId]
    );
    return rows;
},

  async upsertSubject(instructorId, { code, name, colorHex, units }, conn = pool) {
    const [result] = await conn.query(
      `INSERT INTO workload_subjects (instructor_id, subject_code, subject_name, color_hex, units)
         SELECT u.id, ?, ?, ?, ?
         FROM users u WHERE u.public_id = ?
         ON DUPLICATE KEY UPDATE
             subject_name = VALUES(subject_name),
             color_hex    = VALUES(color_hex),
             units        = VALUES(units)`,
      [code, name, colorHex ?? null, units ?? null, instructorId]
    );

    if (result.insertId && result.insertId !== 0) return result.insertId;

    const [[row]] = await conn.query(
      `SELECT ws.id FROM workload_subjects ws
         JOIN users u ON ws.instructor_id = u.id
         WHERE u.public_id = ? AND ws.subject_code = ?`,
      [instructorId, code]
    );
    return row.id;
  },

  async upsertBlock(instructorId, subjectId, { day, startSlot, endSlot, roomId, section, type, colorHex }, conn = pool) {
    await conn.query(
        `INSERT INTO workload_blocks
             (instructor_id, subject_id, day_of_week, start_slot, end_slot,
              room_id, section_name, class_type, color_hex)
         SELECT u.id, ?, ?, ?, ?, ?, ?, ?, ?
         FROM users u WHERE u.public_id = ?
         ON DUPLICATE KEY UPDATE
             subject_id   = VALUES(subject_id),
             end_slot     = VALUES(end_slot),
             room_id      = VALUES(room_id),
             section_name = VALUES(section_name),
             class_type   = VALUES(class_type),
             color_hex    = VALUES(color_hex)`,
        [subjectId, day, startSlot, endSlot,
         roomId ?? null, section ?? null, type ?? 'Lecture', colorHex ?? null,
         instructorId]
    );
},

  async pruneSubjects(instructorId, keepCodes, conn = pool) {
    if (!keepCodes.length) return;
    await conn.query(
      `DELETE ws FROM workload_subjects ws
         JOIN users u ON ws.instructor_id = u.id
         WHERE u.public_id = ?
           AND ws.subject_code NOT IN (?)
           AND ws.id NOT IN (
               SELECT wb.subject_id FROM workload_blocks wb
               JOIN users u2 ON wb.instructor_id = u2.id
               WHERE u2.public_id = ? AND wb.class_type = 'Make Up Class'
           )`,
      [instructorId, keepCodes, instructorId]
    );
  },

  async pruneBlocks(instructorId, keepKeys, conn = pool) {
    if (!keepKeys.length) {
      await conn.query(
        `DELETE wb FROM workload_blocks wb
             JOIN users u ON wb.instructor_id = u.id
             WHERE u.public_id = ? AND wb.class_type != 'Make Up Class'`,
        [instructorId]
      );
      return;
    }

    const conditions = keepKeys.map(() => '(wb.day_of_week = ? AND wb.start_slot = ?)').join(' OR ');
    const flatValues = keepKeys.flatMap(k => [k.day, k.startSlot]);

    await conn.query(
      `DELETE wb FROM workload_blocks wb
         JOIN users u ON wb.instructor_id = u.id
         WHERE u.public_id = ?
           AND wb.class_type != 'Make Up Class'
           AND NOT (${conditions})`,
      [instructorId, ...flatValues]
    );
  },

};

module.exports = WorkloadModel;