const pool = require('../configs/db');

const AuditLogModel = {
    async log(userId, role, action, type) {
        await pool.execute(
            `INSERT INTO audit_logs (user_id, role, action, type) VALUES (?, ?, ?, ?)`,
            [userId, role, action, type]
        );
    },

    async getAll({ limit = 100, offset = 0 } = {}) {
        // query() not execute(): MySQL's prepared-statement protocol rejects a
        // bound LIMIT/OFFSET (ER_WRONG_ARGUMENTS) where MariaDB accepts it.
        const [rows] = await pool.query(
            `SELECT al.id, al.action, al.type, al.created_at,
                    u.first_name, u.last_name, al.role
             FROM audit_logs al
             LEFT JOIN users u ON al.user_id = u.id
             -- Page visits used to be logged as type 'navigation'. They no
             -- longer are, and the rows already stored are left out so the
             -- log shows what people did, not where they looked.
             WHERE al.type <> 'navigation'
             ORDER BY al.created_at DESC
             LIMIT ? OFFSET ?`,
            [Number(limit) || 100, Number(offset) || 0]
        );
        return rows;
    },
};

module.exports = AuditLogModel;