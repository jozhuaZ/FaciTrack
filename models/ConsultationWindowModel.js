const pool = require('../configs/db');
const crypto = require('crypto');
const { to12Hour, formatFullDate } = require('../utils/timeFormat');
const { SLOT_HOLDING_SQL, LIVE_APPOINTMENT_STATUSES, todayDateKey } = require('../services/scheduling');
const { blockedByCalendarSql, calendarBusyIntervals } = require('../services/availability');
const WorkloadModel = require('./WorkloadModel');
const { RESERVATION_MS } = require('./SlotReservationModel');

/**
 * Consultation windows — flexible scheduling.
 *
 * A window is a time range an instructor publishes with a number of sessions
 * (the most bookings it takes). A student types only how long they need — any
 * length up to the window's own length — and reserve() places it at the
 * earliest free time in the window that fits it, then carves
 * a consultation_hours row of exactly that size, with window_id set, and
 * places the usual short hold on it. From there the ordinary booking form and
 * AppointmentModel.createAppointment take over unchanged — so reminders,
 * rooms, Meet links, completion and reports never learn windows exist.
 *
 * Consultations in a window are one-to-one and never overlap. "Occupied" is a
 * carved row holding an appointment (SLOT_HOLDING_SQL — the same definition the
 * fixed slots use) or an unexpired hold. A carved row with neither is free
 * time again and is pruned when it has no appointment history.
 *
 * Whether instructors CREATE windows or fixed slots is the admin switch
 * flexible_scheduling_enabled; windows already published stay bookable either
 * way. See migrations/2026-11-30-flexible-scheduling.sql.
 */

const FLEX = {
    MAX_CAPACITY: 20,       // most sessions one window may take
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* ── Time helpers ── */

/**
 * Minutes since midnight from "13:30", "13:30:00" or "1:30 PM".
 * Null for anything else, so a malformed value is refused rather than guessed.
 */
function parseClock(value) {
    const s = String(value || '').trim();
    let m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
    if (m) {
        const h = Number(m[1]), min = Number(m[2]);
        return h < 24 && min < 60 ? h * 60 + min : null;
    }
    m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(s);
    if (m) {
        let h = Number(m[1]);
        const min = Number(m[2]);
        if (h < 1 || h > 12 || min >= 60) return null;
        const pm = m[3].toUpperCase() === 'PM';
        if (pm && h !== 12) h += 12;
        if (!pm && h === 12) h = 0;
        return h * 60 + min;
    }
    return null;
}

/** "HH:MM:00" for SQL. */
function sqlTime(mins) {
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00`;
}

function label(mins) { return to12Hour(sqlTime(mins)); }

function dateKey(value) { return String(value).slice(0, 10); }

function addDays(key, days) {
    const d = new Date(`${key}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function dayNameOf(key) { return DAY_NAMES[new Date(`${key}T12:00:00Z`).getUTCDay()]; }

function overlaps(aStart, aEnd, bStart, bEnd) { return aStart < bEnd && aEnd > bStart; }

/**
 * Begin a transaction that serialises on the window row.
 *
 * READ COMMITTED, not the default REPEATABLE READ: under REPEATABLE READ the
 * snapshot is fixed by the first plain read, which happens before the window
 * lock is taken — so a student who waited on that lock still read the carved
 * rows as they were before the winner committed, and could take the same
 * minutes. Found by the race test; with READ COMMITTED every read after the
 * lock sees the winner's rows.
 */
async function beginLocked(conn) {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
}

/* ── Shared overlap rule ── */

/**
 * Does anything already published cover [start, end) on this date?
 *
 * The one overlap rule for both kinds of consultation time, used when saving a
 * fixed slot, a window, or a slot opened by "Reschedule all". A fixed slot is
 * a consultation_hours row with no window_id; carved rows are left out because
 * the window they sit in is what covers that time.
 *
 * @returns {Promise<null|{kind: 'slot'|'window', start: string, end: string}>}
 */
async function findScheduleOverlap(conn, instructorId, date, startMins, endMins,
    { excludeWindowId = null, excludeSlotId = null } = {}) {
    const [[slot]] = await conn.execute(
        `SELECT start_time, end_time FROM consultation_hours
          WHERE instructor_id = ? AND consultation_date = ?
            AND window_id IS NULL
            AND LOWER(status) <> 'closed'
            AND start_time < ? AND end_time > ?
            AND id <> ?
          ORDER BY start_time LIMIT 1`,
        [instructorId, date, sqlTime(endMins), sqlTime(startMins), excludeSlotId || 0]
    );
    if (slot) return { kind: 'slot', start: slot.start_time, end: slot.end_time };

    const [[win]] = await conn.execute(
        `SELECT start_time, end_time FROM consultation_windows
          WHERE instructor_id = ? AND consultation_date = ?
            AND status = 'open'
            AND start_time < ? AND end_time > ?
            AND id <> ?
          ORDER BY start_time LIMIT 1`,
        [instructorId, date, sqlTime(endMins), sqlTime(startMins), excludeWindowId || 0]
    );
    if (win) return { kind: 'window', start: win.start_time, end: win.end_time };
    return null;
}

/* ── Occupancy ── */

/**
 * Every carved row in the given windows, with what (if anything) occupies it.
 * One query for any number of windows, so a schedule page costs one round trip.
 */
async function loadCarvedRows(conn, windowIds) {
    if (!windowIds.length) return [];
    const marks = windowIds.map(() => '?').join(',');
    const [rows] = await conn.execute(
        `SELECT ch.id, ch.window_id, ch.start_time, ch.end_time,
                a.id AS appointment_id, a.status AS appointment_status, a.student_id AS appointment_student,
                sr.student_id AS hold_student,
                (sr.expires_at IS NOT NULL AND sr.expires_at > NOW()) AS hold_active
           FROM consultation_hours ch
           LEFT JOIN appointments a ON a.consultation_hour_id = ch.id AND a.status IN (${SLOT_HOLDING_SQL})
           LEFT JOIN slot_reservations sr ON sr.slot_id = ch.id
          WHERE ch.window_id IN (${marks})
          ORDER BY ch.start_time`,
        windowIds
    );
    return rows.map(r => ({
        id: r.id,
        windowId: r.window_id,
        start: parseClock(r.start_time),
        end: parseClock(r.end_time),
        appointmentId: r.appointment_id,
        appointmentStatus: r.appointment_status,
        appointmentStudent: r.appointment_student,
        holdStudent: r.hold_student,
        holdActive: Boolean(Number(r.hold_active)),
    }));
}

/** Booked, or held by somebody other than `viewerId`. */
function isOccupied(row, viewerId = null) {
    if (row.appointmentId) return true;
    return row.holdActive && String(row.holdStudent) !== String(viewerId);
}

/**
 * Remove carved rows that are free and were never booked: a hold that lapsed
 * without a booking leaves one behind. Rows with appointment history stay —
 * the appointments reference them — and are simply free time again.
 */
async function pruneUnusedCarved(conn, windowId = null) {
    // Single-table DELETE: a multi-table one that joins slot_reservations while
    // the delete cascades into it can be refused by InnoDB.
    const [result] = await conn.execute(
        `DELETE FROM consultation_hours
          WHERE window_id IS NOT NULL
            ${windowId ? 'AND window_id = ?' : ''}
            AND NOT EXISTS (SELECT 1 FROM slot_reservations sr
                             WHERE sr.slot_id = consultation_hours.id AND sr.expires_at > NOW())
            AND NOT EXISTS (SELECT 1 FROM appointments a
                             WHERE a.consultation_hour_id = consultation_hours.id)`,
        windowId ? [windowId] : []
    );
    return result.affectedRows;
}

/* ── Validation ── */

/**
 * Check a window's shape. Returns the parsed values, or { message } saying
 * what is wrong in words the instructor can act on.
 */
function validateWindowShape({ timeStart, timeEnd, capacity }) {
    const start = parseClock(timeStart);
    const end = parseClock(timeEnd);
    if (start === null || end === null) return { message: 'Enter a valid start and end time.' };
    if (end <= start) return { message: 'The end time must be after the start time.' };

    const length = end - start;
    const cap = Number(capacity);

    if (!Number.isInteger(cap) || cap < 1 || cap > FLEX.MAX_CAPACITY) {
        return { message: `Sessions per window must be between 1 and ${FLEX.MAX_CAPACITY}.` };
    }
    // The number of sessions is the instructor's call and is not checked
    // against the window's length. Students are still held to the time that
    // is actually free, so a window simply stops taking bookings once its
    // time runs out, whatever its session count says.
    //
    // There is no instructor-set cap on one consultation's length: the window
    // itself is the limit. max_duration_min is kept (it is NOT NULL in the
    // schema) and simply records the window's length.
    return { start, end, capacity: cap, maxDurationMin: length };
}

/** "45 minutes", "1 hour", "1 hour 30 minutes" */
function minutesText(mins) {
    const h = Math.floor(mins / 60), m = mins % 60;
    const parts = [];
    if (h) parts.push(h + (h === 1 ? ' hour' : ' hours'));
    if (m || !h) parts.push(m + (m === 1 ? ' minute' : ' minutes'));
    return parts.join(' ');
}

function overlapMessage(clash, date) {
    const what = clash.kind === 'window' ? 'consultation window' : 'slot';
    return `That time overlaps your ${to12Hour(clash.start)}–${to12Hour(clash.end)} ${what} on ${formatFullDate(date)}.`;
}

/* ── Shaping for pages ── */

function shapeWindow(w, carved, viewerId = null) {
    const mine = carved.filter(r => r.windowId === w.id);
    const occupied = mine.filter(r => isOccupied(r, viewerId));
    const start = parseClock(w.start_time);
    const end = parseClock(w.end_time);
    return {
        id: w.id,
        kind: 'window',
        date: dateKey(w.consultation_date),
        day: w.day_of_the_week,
        recurrenceId: w.recurrence_id,
        start, end,
        timeStart: label(start),
        timeEnd: label(end),
        rawStart: sqlTime(start),
        rawEnd: sqlTime(end),
        capacity: w.capacity,
        status: w.status,
        bookedCount: occupied.filter(r => r.appointmentId).length,
        heldCount: occupied.filter(r => !r.appointmentId).length,
        remaining: Math.max(0, w.capacity - occupied.length),
        occupied: occupied.map(r => ({
            slotId: r.id,
            start: r.start, end: r.end,
            timeStart: label(r.start), timeEnd: label(r.end),
            kind: r.appointmentId ? 'booked' : 'held',
            appointmentId: r.appointmentId || null,
            appointmentStatus: r.appointmentStatus || null,
        })),
    };
}

/**
 * The free stretches of a window once its bookings and any blocking calendar
 * events are taken out, keeping only those long enough to book.
 */
function freeGaps(window, busy = []) {
    const taken = window.occupied.map(o => [o.start, o.end])
        .concat(busy.map(b => [Math.max(b[0], window.start), Math.min(b[1], window.end)]))
        .filter(([s, e]) => e > s)
        .sort((a, b) => a[0] - b[0]);
    const gaps = [];
    let cursor = window.start;
    for (const [s, e] of taken) {
        if (s > cursor) gaps.push([cursor, s]);
        cursor = Math.max(cursor, e);
    }
    if (window.end > cursor) gaps.push([cursor, window.end]);
    return gaps.map(([s, e]) => ({ start: s, end: e, timeStart: label(s), timeEnd: label(e), rawStart: sqlTime(s), rawEnd: sqlTime(e) }));
}

/* ── The model ── */

const ConsultationWindowModel = {

    FLEX,
    parseClock,
    findScheduleOverlap,
    pruneUnusedCarved,
    freeGaps,

    /**
     * An instructor's open windows from today on, with their bookings, for the
     * Consultation Schedule page. Blocked dates are left out, as the fixed
     * slots are.
     */
    async getWindowsForInstructor(publicId) {
        const [windows] = await pool.execute(
            `SELECT cw.*
               FROM consultation_windows cw
               JOIN users u ON u.id = cw.instructor_id
              WHERE u.public_id = ?
                AND cw.status = 'open'
                AND cw.consultation_date >= CURDATE()
                AND NOT EXISTS (
                    SELECT 1 FROM instructor_unavailability iu
                     WHERE iu.instructor_id = u.id AND iu.unavail_date = cw.consultation_date
                )
              ORDER BY cw.consultation_date, cw.start_time`,
            [publicId]
        );
        const carved = await loadCarvedRows(pool, windows.map(w => w.id));
        return windows.map(w => shapeWindow(w, carved));
    },

    /**
     * Every open window for the student booking page, each carrying the reason
     * it can't be booked (as getSlotsForStudentView does for fixed slots) and
     * the free stretches left in it.
     */
    async getWindowsForStudentView(instructorPublicId, studentPublicId = null) {
        const [windows] = await pool.execute(
            `SELECT cw.*, u.id AS instructor_internal_id,
                    (cw.consultation_date <= CURDATE()) AS too_soon,
                    EXISTS (
                        SELECT 1 FROM instructor_unavailability iu
                         WHERE iu.instructor_id = u.id AND iu.unavail_date = cw.consultation_date
                    ) AS date_blocked
               FROM consultation_windows cw
               JOIN users u ON u.id = cw.instructor_id
              WHERE u.public_id = ?
                AND cw.status = 'open'
                AND cw.consultation_date >= CURDATE()
              ORDER BY cw.consultation_date, cw.start_time`,
            [instructorPublicId]
        );
        if (!windows.length) return [];

        let viewerId = null;
        if (studentPublicId) {
            const [[student]] = await pool.execute('SELECT id FROM users WHERE public_id = ?', [studentPublicId]);
            viewerId = student ? student.id : null;
        }

        const carved = await loadCarvedRows(pool, windows.map(w => w.id));
        const dates = windows.map(w => dateKey(w.consultation_date));
        const busy = await calendarBusyIntervals(
            windows[0].instructor_internal_id, dates[0], dates[dates.length - 1]
        );

        return windows.map(w => {
            const shaped = shapeWindow(w, carved, viewerId);
            const dayBusy = busy
                .filter(b => b.date === shaped.date)
                .map(b => [b.startSlot * 30, b.endSlot * 30]);
            const gaps = freeGaps(shaped, dayBusy);
            const myBooking = carved.find(r => r.windowId === w.id && r.appointmentId
                && String(r.appointmentStudent) === String(viewerId)
                && LIVE_APPOINTMENT_STATUSES.includes(r.appointmentStatus));
            return {
                ...shaped,
                gaps,
                tooSoon: Boolean(Number(w.too_soon)),
                dateBlocked: Boolean(Number(w.date_blocked)),
                calendarBusy: dayBusy
                    .map(([s, e]) => [Math.max(s, shaped.start), Math.min(e, shaped.end)])
                    .filter(([s, e]) => e > s)
                    .map(([s, e]) => ({ timeStart: label(s), timeEnd: label(e) })),
                alreadyBooked: Boolean(myBooking),
                bookable: !Number(w.too_soon) && !Number(w.date_blocked)
                    && shaped.remaining > 0 && gaps.length > 0 && !myBooking,
            };
        });
    },

    /**
     * Publish a window, optionally repeating weekly — or, with replaceWindowId,
     * change one in place.
     *
     * Same rules as fixed slots: nothing may overlap another window or slot,
     * nor the workload timetable. On a repeat, the first date must be clear;
     * later weeks that clash are skipped and reported.
     *
     * Editing keeps the row (its carved bookings point at it), and refuses a
     * change that would leave a live booking outside the window or put the
     * capacity below what is already booked.
     *
     * @returns {{count, recurrenceId, skipped, workloadSkipped}} or {{error, message}}
     */
    async saveWindow(publicId, { date, day, timeStart, timeEnd, capacity, repeatWeeks = 1, replaceWindowId = null }) {
        const shape = validateWindowShape({ timeStart, timeEnd, capacity });
        if (shape.message) return { error: 'INVALID', message: shape.message };
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
            return { error: 'INVALID', message: 'Could not tell which date this window is for.' };
        }
        const dayName = DAY_NAMES.includes(day) ? day : dayNameOf(date);

        const conn = await pool.getConnection();
        const refuse = async (result) => { await conn.rollback(); return result; };
        try {
            await beginLocked(conn);

            const [[user]] = await conn.execute('SELECT id FROM users WHERE public_id = ?', [publicId]);
            if (!user) throw new Error('Instructor not found');

            const workloadClash = (d) => WorkloadModel.findConflict(
                publicId, dayNameOf(d), shape.start / 30, shape.end / 30, conn
            );
            const workloadMessage = (c, d) => {
                const subject = [c.subject_code, c.subject_name].filter(Boolean).join(' — ');
                return `That time overlaps your workload schedule${subject ? ` (${subject})` : ''} on ${formatFullDate(d)}. Choose a time outside the timetable.`;
            };

            if (replaceWindowId) {
                const [[old]] = await conn.execute(
                    `SELECT * FROM consultation_windows WHERE id = ? AND instructor_id = ? FOR UPDATE`,
                    [replaceWindowId, user.id]
                );
                if (!old || old.status !== 'open') return refuse({ error: 'NOT_FOUND', message: 'That window no longer exists.' });
                const onDate = dateKey(old.consultation_date);

                const carved = await loadCarvedRows(conn, [old.id]);
                const taken = carved.filter(r => isOccupied(r));
                const outside = taken.find(r => r.start < shape.start || r.end > shape.end);
                if (outside) {
                    return refuse({ error: 'BOOKINGS_OUTSIDE', message:
                        `A student is booked ${label(outside.start)}–${label(outside.end)}, which the new times would leave outside the window. `
                        + 'Keep the window around their booking, or cancel it first.' });
                }
                if (shape.capacity < taken.length) {
                    return refuse({ error: 'CAPACITY_BELOW_BOOKED', message:
                        `${taken.length} student${taken.length === 1 ? ' is' : 's are'} already booked, so the window must take at least ${taken.length}.` });
                }

                const wl = await workloadClash(onDate);
                if (wl) return refuse({ error: 'WORKLOAD_CONFLICT', message: workloadMessage(wl, onDate) });
                const clash = await findScheduleOverlap(conn, user.id, onDate, shape.start, shape.end, { excludeWindowId: old.id });
                if (clash) return refuse({ error: 'OVERLAP', message: overlapMessage(clash, onDate) });

                await conn.execute(
                    `UPDATE consultation_windows
                        SET start_time = ?, end_time = ?, capacity = ?, max_duration_min = ?
                      WHERE id = ?`,
                    [sqlTime(shape.start), sqlTime(shape.end), shape.capacity, shape.maxDurationMin, old.id]
                );
                await conn.commit();
                return { count: 1, updated: true, recurrenceId: old.recurrence_id, skipped: [], workloadSkipped: [] };
            }

            const weeks = Math.max(1, Math.min(52, Number(repeatWeeks) || 1));
            const recurrenceId = weeks > 1 ? crypto.randomUUID() : null;
            const skipped = [];
            const workloadSkipped = [];
            let count = 0;

            for (let week = 0; week < weeks; week++) {
                const onDate = addDays(date, week * 7);

                const wl = await workloadClash(onDate);
                if (wl) {
                    if (week === 0) return refuse({ error: 'WORKLOAD_CONFLICT', message: workloadMessage(wl, onDate) });
                    workloadSkipped.push(onDate);
                    continue;
                }
                const clash = await findScheduleOverlap(conn, user.id, onDate, shape.start, shape.end);
                if (clash) {
                    if (week === 0) return refuse({ error: 'OVERLAP', message: overlapMessage(clash, onDate) });
                    skipped.push(onDate);
                    continue;
                }

                await conn.execute(
                    `INSERT INTO consultation_windows
                        (instructor_id, recurrence_id, day_of_the_week, consultation_date,
                         start_time, end_time, capacity, max_duration_min)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                    [user.id, recurrenceId, dayName, onDate, sqlTime(shape.start), sqlTime(shape.end),
                     shape.capacity, shape.maxDurationMin]
                );
                count++;
            }

            await conn.commit();
            return { count, recurrenceId, skipped, workloadSkipped };
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    },

    /**
     * Take a window down. Refused while a student holds a live booking in it.
     * A window with booking history is closed rather than deleted, the same
     * rule fixed slots follow.
     */
    async deleteWindow(publicId, windowId) {
        const conn = await pool.getConnection();
        try {
            await beginLocked(conn);
            const [[user]] = await conn.execute('SELECT id FROM users WHERE public_id = ?', [publicId]);
            if (!user) throw new Error('Instructor not found');

            const [[win]] = await conn.execute(
                'SELECT id FROM consultation_windows WHERE id = ? AND instructor_id = ? FOR UPDATE',
                [windowId, user.id]
            );
            if (!win) { await conn.rollback(); return { success: false, reason: 'NOT_FOUND' }; }

            const [[live]] = await conn.execute(
                `SELECT COUNT(*) AS n FROM appointments a
                   JOIN consultation_hours ch ON ch.id = a.consultation_hour_id
                  WHERE ch.window_id = ? AND a.status IN ('pending','confirmed')`,
                [windowId]
            );
            if (Number(live.n) > 0) { await conn.rollback(); return { success: false, reason: 'ACTIVE_APPOINTMENT' }; }

            // Unbooked carved rows go (their holds cascade); booked history stays
            await conn.execute(
                `DELETE FROM consultation_hours
                  WHERE window_id = ?
                    AND NOT EXISTS (SELECT 1 FROM appointments a
                                     WHERE a.consultation_hour_id = consultation_hours.id)`,
                [windowId]
            );
            const [[history]] = await conn.execute(
                'SELECT COUNT(*) AS n FROM consultation_hours WHERE window_id = ?', [windowId]
            );

            let softClosed = false;
            if (Number(history.n) > 0) {
                await conn.execute("UPDATE consultation_windows SET status = 'closed' WHERE id = ?", [windowId]);
                softClosed = true;
            } else {
                await conn.execute('DELETE FROM consultation_windows WHERE id = ?', [windowId]);
            }
            await conn.commit();
            return { success: true, softClosed };
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    },

    /**
     * A student asks for a consultation of a given length in a window. The
     * system picks the time: the earliest free start in the window where that
     * length fits. Checked under a lock on the window, so two students racing
     * for the same minutes cannot both win:
     *
     *   - the window is open, dated tomorrow or later, and not on a blocked day
     *   - the length is a whole number of minutes, no longer than the window
     *   - a free stretch that long is left, clear of bookings, other students'
     *     holds and blocking calendar events
     *   - the window still has a place, and the student has no live booking in
     *     it already
     *
     * On success a consultation_hours row of exactly that time is carved (or a
     * free one with the same start is reused) and held for the student.
     *
     * @returns {{success: true, slotId, expiresAt, timeStart, timeEnd}} or {{success: false, reason, message}}
     */
    async reserve(windowId, studentPublicId, durationRaw) {
        const duration = Number(durationRaw);
        const no = (reason, message, extra = {}) => ({ success: false, reason, message, ...extra });
        if (!Number.isInteger(duration) || duration < 1) {
            return no('INVALID_DURATION', 'Enter how many minutes you need, as a whole number.');
        }

        const conn = await pool.getConnection();
        const refuse = async (reason, message, extra) => { await conn.rollback(); return no(reason, message, extra); };
        try {
            await beginLocked(conn);

            const [[student]] = await conn.execute(
                "SELECT id FROM users WHERE public_id = ? AND role = 'Student'", [studentPublicId]
            );
            if (!student) throw new Error('Student not found');

            const [[win]] = await conn.execute(
                `SELECT cw.*,
                        EXISTS (SELECT 1 FROM instructor_unavailability iu
                                 WHERE iu.instructor_id = cw.instructor_id
                                   AND iu.unavail_date = cw.consultation_date) AS date_blocked
                   FROM consultation_windows cw
                  WHERE cw.id = ?
                  FOR UPDATE`,
                [windowId]
            );
            if (!win || win.status !== 'open') return refuse('NOT_FOUND', 'This consultation window is no longer open.');

            const onDate = dateKey(win.consultation_date);
            if (onDate <= todayDateKey()) return refuse('TOO_SOON', 'Consultations are booked from tomorrow onwards.');
            if (Number(win.date_blocked)) return refuse('DATE_BLOCKED', 'The instructor is unavailable on this date.');

            const wStart = parseClock(win.start_time);
            const wEnd = parseClock(win.end_time);
            if (duration > wEnd - wStart) {
                return refuse('TOO_LONG', `The consultation hours are ${label(wStart)}–${label(wEnd)}, which is ${minutesText(wEnd - wStart)}. Enter a shorter duration.`);
            }

            await pruneUnusedCarved(conn, win.id);
            let carved = await loadCarvedRows(conn, [win.id]);

            if (carved.some(r => r.appointmentId && String(r.appointmentStudent) === String(student.id)
                && LIVE_APPOINTMENT_STATUSES.includes(r.appointmentStatus))) {
                return refuse('ALREADY_BOOKED', 'You already have a booking in this consultation window.');
            }

            // A student changing their mind lets go of the time they held before
            const mineHeld = carved.filter(r => r.holdActive && String(r.holdStudent) === String(student.id) && !r.appointmentId);
            if (mineHeld.length) {
                await conn.execute(
                    `DELETE FROM slot_reservations WHERE student_id = ? AND slot_id IN (${mineHeld.map(() => '?').join(',')})`,
                    [student.id, ...mineHeld.map(r => r.id)]
                );
                carved = carved.map(r => (mineHeld.includes(r) ? { ...r, holdActive: false } : r));
            }

            const occupied = carved.filter(r => isOccupied(r, student.id));
            if (occupied.length >= win.capacity) {
                return refuse('FULL', 'This consultation window is fully booked.');
            }

            // Free stretches, earliest first, the same way the booking page
            // works them out — then the first one the length fits in.
            const busy = (await calendarBusyIntervals(win.instructor_id, onDate, onDate))
                .filter(b => b.date === onDate)
                .map(b => [b.startSlot * 30, b.endSlot * 30]);
            const gaps = freeGaps({ start: wStart, end: wEnd, occupied }, busy);
            const fitting = gaps.filter(g => g.end - g.start >= duration);
            if (!fitting.length) {
                const longest = gaps.reduce((m, g) => Math.max(m, g.end - g.start), 0);
                return refuse('NO_ROOM', longest
                    ? `Only ${minutesText(longest)} is free in a row in this window. Enter a shorter duration.`
                    : 'No free time is left in this window.');
            }

            let start = null;
            let end = null;
            let same = null;
            for (const g of fitting) {
                const s = g.start, e = g.start + duration;
                // The calendar rule the rest of the app uses, at the minute
                const [[cal]] = await conn.execute(
                    `SELECT ${blockedByCalendarSql('t.iid', 't.d', 't.s', 't.e')} AS blocked
                       FROM (SELECT ? AS iid, CAST(? AS DATE) AS d, CAST(? AS TIME) AS s, CAST(? AS TIME) AS e) t`,
                    [win.instructor_id, onDate, sqlTime(s), sqlTime(e)]
                );
                if (Number(cal.blocked)) continue;
                // consultation_hours is unique on (instructor, date, start_time)
                const [[row]] = await conn.execute(
                    `SELECT id, window_id FROM consultation_hours
                      WHERE instructor_id = ? AND consultation_date = ? AND start_time = ?
                      FOR UPDATE`,
                    [win.instructor_id, onDate, sqlTime(s)]
                );
                if (row && !(Number(row.window_id) === Number(win.id)
                    && !carved.some(r => r.id === row.id && isOccupied(r, student.id)))) continue;
                start = s; end = e; same = row || null;
                break;
            }
            if (start === null) {
                return refuse('NO_ROOM', 'The instructor has other commitments in the free time left. Enter a shorter duration or choose another window.');
            }

            let slotId;
            if (same) {
                // A free row left by an earlier, cancelled booking at this start
                await conn.execute(
                    "UPDATE consultation_hours SET end_time = ?, status = 'Available', is_booked = 0 WHERE id = ?",
                    [sqlTime(end), same.id]
                );
                slotId = same.id;
            } else {
                const [ins] = await conn.execute(
                    `INSERT INTO consultation_hours
                        (instructor_id, recurrence_id, window_id, day_of_the_week, consultation_date, start_time, end_time, status)
                     VALUES (?, NULL, ?, ?, ?, ?, ?, 'Available')`,
                    [win.instructor_id, win.id, win.day_of_the_week, onDate, sqlTime(start), sqlTime(end)]
                );
                slotId = ins.insertId;
            }

            const expiresAt = new Date(Date.now() + RESERVATION_MS);
            await conn.execute(
                `INSERT INTO slot_reservations (slot_id, student_id, expires_at) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE student_id = VALUES(student_id), expires_at = VALUES(expires_at)`,
                [slotId, student.id, expiresAt]
            );

            await conn.commit();
            return { success: true, slotId, expiresAt, timeStart: label(start), timeEnd: label(end) };
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    },

    /** Housekeeping for the minute job: lapsed holds that were never booked. */
    async pruneAll() {
        return pruneUnusedCarved(pool);
    },
};

module.exports = ConsultationWindowModel;
