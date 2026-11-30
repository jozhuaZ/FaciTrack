/**
 * Telling a student their instructor cancelled — and where they can go next.
 *
 * Two paths cancel on the instructor's side: cancelling one appointment, and
 * blocking a date with appointments on it. Both used to say something
 * different, and the blocked-date one reached the bell only — no push, no
 * email — while the page promised the student would be told. Both now send
 * the same notice on every channel, with the instructor's next few openings
 * in it, so the student can rebook without hunting. The notice links to the
 * cancelled appointment, which carries a Rebook button.
 *
 * Models are required lazily: ConsultationModel uses this, and this reads
 * ConsultationModel, so loading either at the top would make a cycle.
 */

const { notifyUser } = require('./notify');
const { to12Hour, formatFullDate } = require('../utils/timeFormat');

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shortDate(key) {
    const d = new Date(`${String(key).slice(0, 10)}T12:00:00Z`);
    return `${DAY_SHORT[d.getUTCDay()]}, ${MONTH_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function minsOf(label) {
    const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(label).trim());
    if (!m) return 0;
    let h = Number(m[1]) % 12;
    if (m[3].toUpperCase() === 'PM') h += 12;
    return h * 60 + Number(m[2]);
}

/**
 * The instructor's next bookable times, fixed slots and flexible windows
 * together, soonest first. Uses the same queries the booking page does, so
 * nothing offered here is then refused there (blocked days, calendar events,
 * same-day closure are all already filtered).
 *
 * @param {string} instructorPublicId
 * @param {{limit?: number, excludeSlotIds?: number[]}} [opts]
 *        excludeSlotIds: the slot just freed by the cancellation — offering a
 *        student back the very time the instructor cannot make is no help.
 * @returns {Promise<Array<{date, label}>>}
 */
async function nextOpenings(instructorPublicId, { limit = 3, excludeSlotIds = [], excludeAt = null } = {}) {
    const ConsultationModel = require('../models/ConsultationModel');
    const ConsultationWindowModel = require('../models/ConsultationWindowModel');
    const skip = new Set(excludeSlotIds.map(Number));

    const [groups, windows] = await Promise.all([
        ConsultationModel.getBookableSlotsByInstructor(instructorPublicId),
        ConsultationWindowModel.getWindowsForStudentView(instructorPublicId),
    ]);

    // The cancelled consultation's own time: a window it was freed from would
    // otherwise offer that very time straight back. The window is still
    // offered, from where the cancelled consultation would have ended.
    const cut = excludeAt ? {
        date: String(excludeAt.date).slice(0, 10),
        start: minsOf(to12Hour(String(excludeAt.startTime))),
        end: excludeAt.endTime ? minsOf(to12Hour(String(excludeAt.endTime))) : null,
    } : null;
    // A blocked day offers nothing on it at all, whatever the order in which
    // the block and the cancellation were saved
    const skipDate = excludeAt && excludeAt.wholeDay ? cut.date : null;
    const MIN = 15;
    function windowStart(w) {
        for (const g of w.gaps) {
            let s = minsOf(g.timeStart);
            const e = minsOf(g.timeEnd);
            if (cut && w.date === cut.date && s <= cut.start && cut.start < e) {
                if (cut.end === null) continue;
                s = Math.max(s, cut.end);
            }
            if (e - s >= MIN) return s;
        }
        return null;
    }
    const clock = m => to12Hour(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`);

    const open = [];
    groups.forEach(g => g.subSlots.forEach(s => {
        if (s.isBooked || skip.has(Number(s.id))) return;
        open.push({
            date: g.date, mins: minsOf(s.timeStart),
            label: `${shortDate(g.date)}, ${s.timeStart} – ${s.timeEnd}`,
            short: `${shortDate(g.date)} ${s.timeStart}`,
        });
    }));
    windows.forEach(w => {
        if (!w.bookable) return;
        const start = windowStart(w);
        if (start === null) return;
        open.push({
            date: w.date, mins: start,
            label: `${shortDate(w.date)}, from ${clock(start)} (you choose how long)`,
            short: `${shortDate(w.date)} from ${clock(start)}`,
        });
    });

    open.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.mins - b.mins));
    return open
        .filter(o => o.date !== skipDate)
        .slice(0, limit)
        .map(({ date, label, short }) => ({ date, label, short }));
}

// notifications.message is VARCHAR(255): the bell and push text has to fit
const IN_APP_MAX = 255;

/**
 * The bell/push sentence: what happened, why, and as many next openings as
 * fit. The email carries the full list, so nothing is lost by trimming here.
 */
function inAppMessage(what, reason, openings) {
    const tail = ' Tap to rebook.';
    let why = reason ? ` (${reason})` : '';
    // A long reason gives way before the openings do
    const room = IN_APP_MAX - what.length - 1 - tail.length;
    if (why.length > Math.min(room, 80)) why = ` (${reason.slice(0, Math.max(0, Math.min(room, 80) - 4))}…)`;

    for (let n = openings.length; n >= 0; n--) {
        const next = n ? ` Next open: ${openings.slice(0, n).map(o => o.short).join('; ')}.` : '';
        const text = `${what}${why}.${next}${tail}`;
        if (text.length <= IN_APP_MAX) return text;
    }
    return `${what}.`.slice(0, IN_APP_MAX);
}

/**
 * Send the cancellation notice. Never throws: the cancellation has already
 * committed, and a failed notice must not turn it into an error page.
 *
 * @param {object} p
 * @param {number} p.studentId           users.id
 * @param {number} p.appointmentId
 * @param {string} p.instructorName
 * @param {string} p.instructorPublicId
 * @param {string} p.date                consultation date (YYYY-MM-DD)
 * @param {string} p.startTime           TIME
 * @param {string|null} p.reason
 * @param {'cancelled'|'unavailable'} [p.cause]
 * @param {number[]} [p.excludeSlotIds]
 */
async function notifyInstructorCancelled(p) {
    try {
        const dateLabel = formatFullDate(String(p.date).slice(0, 10));
        const timeLabel = to12Hour(String(p.startTime));
        let openings = [];
        try {
            openings = await nextOpenings(p.instructorPublicId, {
                excludeSlotIds: p.excludeSlotIds || [],
                excludeAt: {
                    date: p.date, startTime: p.startTime, endTime: p.endTime || null,
                    wholeDay: p.cause === 'unavailable',
                },
            });
        } catch (err) {
            console.error('[CancellationNotice] Could not work out next openings:', err.message);
        }

        const what = p.cause === 'unavailable'
            ? `${p.instructorName} is unavailable on ${dateLabel}, so your consultation at ${timeLabel} was cancelled`
            : `${p.instructorName} cancelled your consultation on ${dateLabel} at ${timeLabel}`;
        await notifyUser(
            p.studentId,
            p.cause === 'unavailable' ? 'unavailability' : 'cancellation',
            inAppMessage(what, p.reason, openings),
            p.appointmentId,
            {
                pushTitle: 'Consultation Cancelled',
                email: {
                    heading: 'Consultation Cancelled',
                    status: 'cancelled',
                    message: `${what}. You can book another time with the same details using <strong>Rebook</strong> on the appointment.`,
                    details: [
                        { label: 'Instructor', value: p.instructorName },
                        { label: 'Date', value: dateLabel },
                        { label: 'Time', value: timeLabel },
                        { label: 'Reason', value: p.reason || null },
                        ...openings.map((o, i) => ({ label: i === 0 ? 'Next open time' : 'Also open', value: o.label })),
                    ],
                },
            }
        );
    } catch (err) {
        console.error('[CancellationNotice] Failed to notify the student:', err);
    }
}

module.exports = { nextOpenings, notifyInstructorCancelled, inAppMessage };
