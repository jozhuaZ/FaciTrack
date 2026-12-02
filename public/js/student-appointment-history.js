/**
 * One instructor's consultation history, as the student sees it.
 *
 * Owns the cancel dialog and the ?openApt= highlight that notification links
 * arrive with.
 */
(function () {
    'use strict';

    var pendingCancelId = null;
    var modal = document.getElementById('declineModal');

    function formatFullDate(dateStr) {
        var d = new Date(dateStr + (String(dateStr).includes('T') ? '' : 'T00:00:00'));
        return d.toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
    }

    function showToast(type, title, message) {
        var container = document.getElementById('toastContainer');
        if (!container) return;
        var toast = document.createElement('div');
        toast.className = 'toast ' + type;
        toast.innerHTML = '<div class="toast-content">' +
            '<p class="toast-title"></p><p class="toast-message"></p></div>';
        toast.querySelector('.toast-title').textContent = title;
        toast.querySelector('.toast-message').textContent = message;
        container.appendChild(toast);
        setTimeout(function () {
            toast.style.opacity = '0';
            setTimeout(function () { toast.remove(); }, 300);
        }, 4000);
    }

    window.showDeclineModal = function (appointmentId, facultyName, date, slot) {
        pendingCancelId = appointmentId;
        document.getElementById('declineModalText').textContent =
            'You are about to cancel your appointment with ' + facultyName +
            ' scheduled for ' + formatFullDate(date) + ' at ' + slot + '. This action cannot be undone.';
        modal.classList.add('show');
    };

    window.hideDeclineModal = function () {
        modal.classList.remove('show');
        pendingCancelId = null;
    };

    window.confirmDecline = async function () {
        if (!pendingCancelId) return;

        var btn = document.querySelector('.decline-modal-confirm');
        btn.disabled = true;
        btn.textContent = 'Canceling…';

        try {
            var res = await fetch('/student/appointments/' + pendingCancelId + '/cancel', { method: 'POST' });
            var data = await res.json();
            if (!data.success) throw new Error(data.error || 'Failed to cancel appointment.');

            window.hideDeclineModal();
            showToast('success', 'Appointment Canceled',
                'Your appointment has been canceled. The instructor will be notified.');
            setTimeout(function () { window.location.reload(); }, 1800);
        } catch (err) {
            showToast('error', 'Error', err.message || 'Failed to cancel appointment. Please try again.');
            btn.disabled = false;
            btn.textContent = 'Yes, Cancel';
        }
    };

    modal.addEventListener('click', function (event) {
        if (event.target === modal) window.hideDeclineModal();
    });
    document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && modal.classList.contains('show')) window.hideDeclineModal();
    });

    // ── Search and filter ──
    window.CardFilter.create({
        cardSelector: '.apt-list-card',
        search: '#aptSearch',
        filters: [{ selector: '#aptStatus', attr: 'status' }],
        count: '#aptCount',
        empty: '#aptEmpty',
        noun: 'appointment',
        // An "Upcoming" heading above nothing reads as a bug, so a section
        // whose cards are all filtered out goes with them.
        onFilter: function () {
            document.querySelectorAll('.history-section').forEach(function (section) {
                var anyVisible = section.querySelector('.apt-list-card:not([hidden])');
                section.hidden = !anyVisible;
            });
        },
    });

    /* ── List / calendar ──
       The calendar holds this instructor's bookings only. Picking a day lists
       that day's bookings under it as copies of the list's own cards, so their
       buttons (cancel, copy link, consultation form) work the same. */
    (function () {
        var APTS = window.STUDENT_HISTORY_APTS || [];
        var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                      'July', 'August', 'September', 'October', 'November', 'December'];
        var listBtn = document.getElementById('btnHistoryList');
        var calBtn = document.getElementById('btnHistoryCalendar');
        var listView = document.getElementById('historyListView');
        var calView = document.getElementById('historyCalendarView');
        var grid = document.getElementById('calendarGrid');
        if (!listBtn || !calBtn || !grid) return;

        function pad(n) { return String(n).padStart(2, '0'); }
        function keyOf(y, m, d) { return y + '-' + pad(m + 1) + '-' + pad(d); }

        var byDate = {};
        APTS.forEach(function (a) { (byDate[a.date] = byDate[a.date] || []).push(a); });

        // Open on the month that matters: the next booking still to come, else
        // the most recent one, else this month.
        var now = new Date();
        var todayKey = keyOf(now.getFullYear(), now.getMonth(), now.getDate());
        var dates = Object.keys(byDate).sort();
        var focus = dates.find(function (d) { return d >= todayKey; }) || dates[dates.length - 1] || todayKey;
        var year = Number(focus.slice(0, 4));
        var month = Number(focus.slice(5, 7)) - 1;
        var picked = null;

        function setView(calendar) {
            listView.classList.toggle('active', !calendar);
            calView.classList.toggle('active', calendar);
            listBtn.classList.toggle('active', !calendar);
            calBtn.classList.toggle('active', calendar);
            listBtn.setAttribute('aria-pressed', String(!calendar));
            calBtn.setAttribute('aria-pressed', String(calendar));
            if (calendar) render();
        }
        listBtn.addEventListener('click', function () { setView(false); });
        calBtn.addEventListener('click', function () { setView(true); });

        function dayCell(number, extra) {
            var el = document.createElement('div');
            el.className = 'calendar-day' + (extra ? ' ' + extra : '');
            var num = document.createElement('div');
            num.className = 'calendar-day-number';
            num.textContent = number;
            el.appendChild(num);
            return el;
        }

        function showDay(key) {
            picked = key;
            var title = document.getElementById('historyDayTitle');
            var box = document.getElementById('historyDayCards');
            box.innerHTML = '';
            var list = byDate[key] || [];
            var label = new Date(key + 'T00:00:00').toLocaleDateString('en-PH',
                { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
            title.textContent = list.length
                ? label + ' · ' + list.length + ' appointment' + (list.length === 1 ? '' : 's')
                : 'No appointments on ' + label;
            list.forEach(function (a) {
                var card = document.querySelector('#historyListView .apt-list-card[data-apt-id="' + a.id + '"]');
                if (!card) return;
                var copy = card.cloneNode(true);
                copy.hidden = false;           // the list's filter may have hidden it
                copy.classList.remove('is-target');
                box.appendChild(copy);
            });
            grid.querySelectorAll('.calendar-day.selected').forEach(function (el) { el.classList.remove('selected'); });
            var cell = grid.querySelector('.calendar-day[data-date="' + key + '"]');
            if (cell) cell.classList.add('selected');
        }

        function render() {
            document.getElementById('calendarMonthYear').textContent = MONTHS[month] + ' ' + year;
            var headers = Array.prototype.slice.call(grid.querySelectorAll('.calendar-day-header'));
            grid.innerHTML = '';
            headers.forEach(function (h) { grid.appendChild(h); });

            var firstDay = new Date(year, month, 1).getDay();
            var daysInMonth = new Date(year, month + 1, 0).getDate();
            var daysInPrev = new Date(year, month, 0).getDate();

            for (var i = firstDay - 1; i >= 0; i--) grid.appendChild(dayCell(daysInPrev - i, 'other-month'));

            for (var day = 1; day <= daysInMonth; day++) {
                var key = keyOf(year, month, day);
                var list = byDate[key] || [];
                var cell = dayCell(day, key === todayKey ? 'today' : '');
                cell.dataset.date = key;
                if (list.length) {
                    cell.classList.add('has-appointments');
                    var dots = document.createElement('div');
                    dots.className = 'calendar-day-dots';
                    list.forEach(function (a) {
                        var dot = document.createElement('div');
                        dot.className = 'calendar-day-dot ' + a.status;
                        dot.title = a.slot + ' · ' + a.status;
                        dots.appendChild(dot);
                    });
                    cell.appendChild(dots);
                    cell.setAttribute('role', 'button');
                    cell.tabIndex = 0;
                    cell.setAttribute('aria-label', key + ', ' + list.length + ' appointment' + (list.length === 1 ? '' : 's'));
                    (function (k) {
                        cell.addEventListener('click', function () { showDay(k); });
                        cell.addEventListener('keydown', function (e) {
                            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showDay(k); }
                        });
                    }(key));
                } else {
                    cell.classList.add('is-empty');
                }
                if (key === picked) cell.classList.add('selected');
                grid.appendChild(cell);
            }

            var total = firstDay + daysInMonth;
            var rest = total % 7 === 0 ? 0 : 7 - (total % 7);
            for (var n = 1; n <= rest; n++) grid.appendChild(dayCell(n, 'other-month'));

            // Show the focused day's bookings straight away the first time
            if (!picked && byDate[focus] && focus.slice(0, 7) === keyOf(year, month, 1).slice(0, 7)) showDay(focus);
        }

        document.getElementById('btnPrevMonth').addEventListener('click', function () {
            month--; if (month < 0) { month = 11; year--; } render();
        });
        document.getElementById('btnNextMonth').addEventListener('click', function () {
            month++; if (month > 11) { month = 0; year++; } render();
        });
    }());

    // A notification linked straight to one booking — bring it into view and
    // mark it, so the student is not left scanning the page for what changed.
    var openApt = window.STUDENT_OPEN_APT;
    if (openApt) {
        var card = document.querySelector('.apt-list-card[data-apt-id="' + openApt + '"]');
        if (card) {
            card.classList.add('is-target');
            setTimeout(function () {
                card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }, 150);
            setTimeout(function () { card.classList.remove('is-target'); }, 4000);
        }
    }

    /* ── The consultation log form ──
       Only completed consultations carry the button. Opens the same preview
       as the instructor's, with its Download PDF button; the server checks the
       booking is this student's and is completed. */
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-consultation-form]');
        if (!btn || !window.ExportSystem) return;
        window.ExportSystem.openPreview({
            title: 'Consultation Log Form',
            subtitle: btn.getAttribute('data-form-subtitle') || '',
            pdf: { url: '/student/appointments/' + encodeURIComponent(btn.getAttribute('data-consultation-form')) + '/consultation-form' },
        });
    });

    /* ── Copying a meeting link ──
       Joining from the phone you booked on is one tap, but the common case is
       booking on a phone and joining from a laptop, and that needs the link
       out of the page. Delegated, so cards re-rendered by the filter keep
       working. */
    document.addEventListener('click', function (e) {
        var btn = e.target.closest('[data-copy-link]');
        if (!btn) return;

        var link = btn.getAttribute('data-copy-link');
        var restore = function () { btn.textContent = 'Copy'; };

        function fallback() {
            // clipboard.writeText needs a secure context, and this app is
            // reached over plain http on the campus network as well as https.
            var field = document.createElement('textarea');
            field.value = link;
            field.setAttribute('readonly', '');
            field.style.position = 'fixed';
            field.style.opacity = '0';
            document.body.appendChild(field);
            field.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
            document.body.removeChild(field);
            return ok;
        }

        function done(ok) {
            btn.textContent = ok ? 'Copied' : 'Press Ctrl+C';
            if (ok) showToast('success', 'Copied', 'The meeting link is on your clipboard.');
            setTimeout(restore, 2000);
        }

        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(link).then(function () { done(true); },
                function () { done(fallback()); });
        } else {
            done(fallback());
        }
    });
}());
