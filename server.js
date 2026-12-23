
"use strict";

const express = require("express");
const cors = require("cors");
const path = require("path");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT || 5000);

app.use(cors());
app.use(express.json({ limit: "1mb" }));


// MYSQL CONNECTION


const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "smart_street_light",
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true
});


// HELPERS


function cleanString(value, maxLength = 255) {
    return String(value ?? "").trim().slice(0, maxLength);
}

function numberOrNull(value) {
    if (value === "" || value === null || value === undefined) {
        return null;
    }

    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function toMySQLDate(value) {
    if (!value) {
        return new Date().toISOString().slice(0, 19).replace("T", " ");
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new Error("Invalid timestamp");
    }

    return date.toISOString().slice(0, 19).replace("T", " ");
}


// FAULT DETECTION


function checkStreetLightFault(voltage, current) {
    voltage = Number(voltage);
    current = Number(current);

    if (
        !Number.isFinite(voltage) ||
        !Number.isFinite(current) ||
        voltage < 0 ||
        current < 0
    ) {
        return {
            status: "UNKNOWN",
            faultDetected: false,
            faultMessage: "Invalid sensor readings"
        };
    }

    // Both readings zero = power supply fault.
    if (voltage === 0 && current === 0) {
        return {
            status: "FAULT",
            faultDetected: true,
            faultMessage: "Power supply failure"
        };
    }

    // Your specified normal test values, with small tolerances.
    if (
        Math.abs(voltage - 0.06) <= 0.02 &&
        Math.abs(current - 0.15) <= 0.03
    ) {
        return {
            status: "NORMAL",
            faultDetected: false,
            faultMessage: "No fault detected"
        };
    }

    return {
        status: "CHECK",
        faultDetected: false,
        faultMessage: "Sensor readings need verification"
    };
}

// ========================================
// DATABASE SETUP
// Existing tables are not recreated if they
// already exist.
// ========================================

async function setupDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(50) NOT NULL UNIQUE,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(20) NOT NULL DEFAULT 'user',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS street_lights (
            id INT AUTO_INCREMENT PRIMARY KEY,
            light_id VARCHAR(20) NOT NULL UNIQUE,
            area VARCHAR(150) NOT NULL DEFAULT 'General Area',
            latitude DECIMAL(10,6) NULL,
            longitude DECIMAL(10,6) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS sensor_data (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            light_id VARCHAR(20) NOT NULL,
            voltage DECIMAL(10,2) NULL,
            \`current\` DECIMAL(10,3) NULL,
            brightness DECIMAL(10,2) NULL,
            status VARCHAR(20) DEFAULT 'OFF',
            recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_sensor_light_time (light_id, recorded_at)
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS fault_reports (
            id INT AUTO_INCREMENT PRIMARY KEY,
            fault_id INT NULL UNIQUE,
            light_id VARCHAR(20) NOT NULL,
            area VARCHAR(150) NULL,
            fault_type VARCHAR(100) NOT NULL,
            reported_time DATETIME NULL,
            status VARCHAR(30) NOT NULL DEFAULT 'In Progress',
            resolved_time DATETIME NULL,
            priority VARCHAR(20) DEFAULT 'Medium',
            technician VARCHAR(100) NULL,
            description TEXT NULL
        )
    `);

    console.log("Database connection and table checks completed.");
}

// ========================================
// HEALTH CHECK
// ========================================

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        res.json({
            success: true,
            message: "Backend and MySQL connected"
        });
    } catch (error) {
        console.error("Health check:", error.message);

        res.status(500).json({
            success: false,
            message: "Database connection failed"
        });
    }
});

// ========================================
// LOGIN API
// ========================================

app.post("/api/login", async (req, res) => {
    try {
        const username = cleanString(req.body.username, 50);
        const password = String(req.body.password ?? "");

        if (!username || !password) {
            return res.status(400).json({
                success: false,
                message: "Username and password are required"
            });
        }

        const [users] = await pool.query(
            `SELECT id, username, password_hash, role
             FROM users
             WHERE username = ?
             LIMIT 1`,
            [username]
        );

        if (
            users.length === 0 ||
            !(await bcrypt.compare(password, users[0].password_hash))
        ) {
            return res.status(401).json({
                success: false,
                message: "Invalid username or password"
            });
        }

        res.json({
            success: true,
            user: {
                id: users[0].id,
                username: users[0].username,
                role: users[0].role
            }
        });
    } catch (error) {
        console.error("Login error:", error.message);

        res.status(500).json({
            success: false,
            message: "Login failed"
        });
    }
});

// ========================================
// GET STREET LIGHTS
// ========================================

app.get("/api/lights", async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT
                light_id AS LightID,
                area AS Area,
                latitude AS Latitude,
                longitude AS Longitude
            FROM street_lights
            ORDER BY id DESC
        `);

        res.json(rows);
    } catch (error) {
        console.error("Get lights:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load street lights"
        });
    }
});

// ========================================
// ADD STREET LIGHT
// ========================================

app.post("/api/lights", async (req, res) => {
    try {
        const lightId = cleanString(req.body.lightId, 20);
        const area = cleanString(req.body.area, 150);

        if (!lightId || !area) {
            return res.status(400).json({
                success: false,
                message: "Light ID and area are required"
            });
        }

        const [result] = await pool.query(
            `INSERT INTO street_lights
                (light_id, area, latitude, longitude)
             VALUES (?, ?, ?, ?)`,
            [
                lightId,
                area,
                numberOrNull(req.body.latitude),
                numberOrNull(req.body.longitude)
            ]
        );

        res.status(201).json({
            success: true,
            id: result.insertId,
            message: "Street light registered"
        });
    } catch (error) {
        console.error("Add light:", error.message);

        res.status(500).json({
            success: false,
            message: error.code === "ER_DUP_ENTRY"
                ? "This Light ID already exists"
                : "Unable to save street light"
        });
    }
});

// ========================================
// GET FAULT REPORTS
// ========================================

app.get("/api/faults", async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT
                f.fault_id AS FaultID,
                f.light_id AS LightID,
                COALESCE(NULLIF(f.area, ''), l.area, '') AS Area,
                f.fault_type AS FaultType,
                f.reported_time AS ReportedTime,
                f.status AS Status,
                f.resolved_time AS ResolvedTime,
                COALESCE(f.priority, 'Medium') AS Priority,
                COALESCE(f.technician, '') AS Technician,
                COALESCE(f.description, '') AS Description
            FROM fault_reports f
            LEFT JOIN street_lights l
                ON f.light_id = l.light_id
            ORDER BY f.reported_time DESC, f.id DESC
        `);

        res.json(rows);
    } catch (error) {
        console.error("Get faults:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load fault reports"
        });
    }
});

// ========================================
// MANUAL FAULT REPORT
// ========================================

app.post("/api/faults", async (req, res) => {
    const lightId = cleanString(req.body.lightId, 20);
    const area = cleanString(req.body.area, 150) || "General Area";
    const faultType = cleanString(req.body.faultType, 100);
    const priority = cleanString(req.body.priority || "Medium", 20);
    const technician = cleanString(req.body.technician, 100);
    const description = String(req.body.description ?? "");

    if (!lightId || !faultType) {
        return res.status(400).json({
            success: false,
            message: "Light ID and fault type are required"
        });
    }

    if (description.length > 10000) {
        return res.status(400).json({
            success: false,
            message: "Description is too long"
        });
    }

    let connection;

    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();

        await connection.query(
            `INSERT INTO street_lights (light_id, area)
             VALUES (?, ?)
             ON DUPLICATE KEY UPDATE light_id = VALUES(light_id)`,
            [lightId, area]
        );

        const [result] = await connection.query(
            `INSERT INTO fault_reports
                (light_id, area, fault_type, reported_time,
                 status, priority, technician, description)
             VALUES (?, ?, ?, NOW(), 'In Progress', ?, ?, ?)`,
            [
                lightId,
                area,
                faultType,
                priority,
                technician,
                description
            ]
        );

        await connection.query(
            `UPDATE fault_reports
             SET fault_id = id
             WHERE id = ? AND fault_id IS NULL`,
            [result.insertId]
        );

        await connection.commit();

        res.status(201).json({
            success: true,
            faultId: result.insertId,
            message: "Fault report saved successfully"
        });
    } catch (error) {
        if (connection) {
            await connection.rollback();
        }

        console.error("Save fault:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to save fault report"
        });
    } finally {
        if (connection) connection.release();
    }
});

// ========================================
// RESOLVE FAULTS FOR A LIGHT
// ========================================

app.put("/api/faults/light/:lightId/resolve", async (req, res) => {
    try {
        const lightId = cleanString(req.params.lightId, 20);

        const [result] = await pool.query(
            `UPDATE fault_reports
             SET status = 'Resolved',
                 resolved_time = NOW()
             WHERE light_id = ?
               AND LOWER(status) <> 'resolved'`,
            [lightId]
        );

        res.json({
            success: true,
            affectedRows: result.affectedRows,
            message: "Fault status updated"
        });
    } catch (error) {
        console.error("Resolve fault:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to resolve faults"
        });
    }
});

// ========================================
// GET SENSOR HISTORY
// ========================================

app.get("/api/sensors", async (req, res) => {
    try {
        const params = [];

        let sql = `
            SELECT
                light_id AS LightID,
                recorded_at AS Timestamp,
                status AS LightStatus,
                voltage AS Voltage,
                \`current\` AS CurrentValue,
                brightness AS BrightnessValue
            FROM sensor_data
        `;

        if (req.query.lightId && req.query.lightId !== "all") {
            sql += " WHERE light_id = ?";
            params.push(cleanString(req.query.lightId, 20));
        }

        sql += " ORDER BY recorded_at DESC, id DESC LIMIT 100";

        const [rows] = await pool.query(sql, params);

        res.json(rows.map(row => ({
            LightID: row.LightID,
            Timestamp: row.Timestamp,
            LightStatus: row.LightStatus,
            Voltage: row.Voltage,
            "Current(A)": row.CurrentValue,
            "Brightness(Lux)": row.BrightnessValue
        })));
    } catch (error) {
        console.error("Get sensors:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load sensor readings"
        });
    }
});

// ========================================
// GET LATEST SENSOR READING
// ========================================

app.get("/api/sensors/latest", async (req, res) => {
    try {
        const params = [];

        let sql = `
            SELECT
                light_id AS LightID,
                recorded_at AS Timestamp,
                status AS LightStatus,
                voltage AS Voltage,
                \`current\` AS CurrentValue,
                brightness AS BrightnessValue
            FROM sensor_data
        `;

        if (req.query.lightId && req.query.lightId !== "all") {
            sql += " WHERE light_id = ?";
            params.push(cleanString(req.query.lightId, 20));
        }

        sql += " ORDER BY recorded_at DESC, id DESC LIMIT 1";

        const [rows] = await pool.query(sql, params);

        if (!rows.length) {
            return res.json(null);
        }

        const row = rows[0];

        res.json({
            LightID: row.LightID,
            Timestamp: row.Timestamp,
            LightStatus: row.LightStatus,
            Voltage: row.Voltage,
            "Current(A)": row.CurrentValue,
            "Brightness(Lux)": row.BrightnessValue
        });
    } catch (error) {
        console.error("Latest sensor:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to load latest sensor reading"
        });
    }
});

// ========================================
// ESP32 SENSOR POST API
// ESP32 must send JSON to this endpoint.
// ========================================

app.post("/api/sensors", async (req, res) => {
    let connection;

    try {
        const lightId = cleanString(
            req.body.lightId || req.body.light_id,
            20
        );

        const voltage = numberOrNull(req.body.voltage);
        const current = numberOrNull(req.body.current);
        const brightness = numberOrNull(req.body.brightness);

        if (
            !lightId ||
            voltage === null ||
            current === null ||
            voltage < 0 ||
            current < 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid lightId, voltage and current are required"
            });
        }

        const fault = checkStreetLightFault(voltage, current);

        const requestedStatus = cleanString(
            req.body.status || req.body.lightStatus || "ON",
            20
        ).toUpperCase();

        if (!["ON", "OFF"].includes(requestedStatus)) {
            return res.status(400).json({
                success: false,
                message: "Status must be ON or OFF"
            });
        }

        const lightStatus = fault.faultDetected
            ? "OFF"
            : requestedStatus;

        const timestamp = toMySQLDate(req.body.timestamp);

        connection = await pool.getConnection();
        await connection.beginTransaction();

        await connection.query(
            `INSERT INTO street_lights (light_id, area)
             VALUES (?, 'General Area')
             ON DUPLICATE KEY UPDATE light_id = VALUES(light_id)`,
            [lightId]
        );

        const [sensorResult] = await connection.query(
            `INSERT INTO sensor_data
                (light_id, voltage, \`current\`, brightness, status, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                lightId,
                voltage,
                current,
                brightness,
                lightStatus,
                timestamp
            ]
        );

        let faultId = null;

        if (fault.faultDetected) {
            const [existingFaults] = await connection.query(
                `SELECT id
                 FROM fault_reports
                 WHERE light_id = ?
                   AND fault_type = ?
                   AND LOWER(status) <> 'resolved'
                 LIMIT 1`,
                [lightId, fault.faultMessage]
            );

            if (existingFaults.length) {
                faultId = existingFaults[0].id;
            } else {
                const [faultResult] = await connection.query(
                    `INSERT INTO fault_reports
                        (light_id, area, fault_type, reported_time,
                         status, priority, description)
                     VALUES (?, 'General Area', ?, NOW(),
                             'In Progress', 'High', ?)`,
                    [lightId, fault.faultMessage, fault.faultMessage]
                );

                faultId = faultResult.insertId;

                await connection.query(
                    `UPDATE fault_reports
                     SET fault_id = id
                     WHERE id = ? AND fault_id IS NULL`,
                    [faultId]
                );
            }
        }

        // Automatically resolve old power-supply reports when
        // the readings return to the requested normal range.
        if (fault.status === "NORMAL") {
            await connection.query(
                `UPDATE fault_reports
                 SET status = 'Resolved',
                     resolved_time = NOW()
                 WHERE light_id = ?
                   AND fault_type = 'Power supply failure'
                   AND LOWER(status) <> 'resolved'`,
                [lightId]
            );
        }

        await connection.commit();

        console.log("Live sensor reading:", {
            lightId,
            voltage,
            current,
            lightStatus,
            faultStatus: fault.status
        });

        res.status(201).json({
            success: true,
            message: "Sensor data saved successfully",
            sensorId: sensorResult.insertId,
            lightId,
            voltage,
            current,
            status: fault.status,
            lightStatus,
            faultDetected: fault.faultDetected,
            faultMessage: fault.faultMessage,
            faultId,
            timestamp
        });
    } catch (error) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error("Rollback error:", rollbackError.message);
            }
        }

        console.error("Save sensor error:", error.message);

        res.status(500).json({
            success: false,
            message: "Unable to save sensor data",
            error: process.env.NODE_ENV === "development"
                ? error.message
                : undefined
        });
    } finally {
        if (connection) connection.release();
    }
});

// ========================================
// SERVE WEBSITE FILES
// ========================================

const frontendPath = path.join(__dirname, "..");

app.use(express.static(frontendPath));

app.get("/", (req, res) => {
    res.sendFile(path.join(frontendPath, "index.html"));
});

// ========================================
// START SERVER
// ========================================

async function startServer() {
    try {
        await setupDatabase();

        app.listen(PORT, "0.0.0.0", () => {
            console.log("-----------------------------------");
            console.log("Smart Street Light server started");
            console.log(`Website: http://localhost:${PORT}`);
            console.log(`Health:  http://localhost:${PORT}/api/health`);
            console.log(`Lights:  http://localhost:${PORT}/api/lights`);
            console.log(`Faults:  http://localhost:${PORT}/api/faults`);
            console.log(`Sensors: http://localhost:${PORT}/api/sensors`);
            console.log("-----------------------------------");
        });
    } catch (error) {
        console.error("Server startup failed:", error.message);
        process.exit(1);
    }
}

startServer();
