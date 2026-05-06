'use strict';

// Email dispatch service. Pluggable backend:
//   EMAIL_BACKEND=none|smtp|sendgrid|ses
//
// Used as fallback for high-priority notifications (invites, creator_live)
// when the user has opted in (emailNotifications=true in their profile).

const BACKEND = process.env.EMAIL_BACKEND || 'none';
const log = require('../log').child({ subsystem: 'email-service' });

async function sendEmailNone() { return { sent: false, reason: 'disabled' }; }

async function sendEmailSmtp({ to, subject, text, html }) {
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'localhost',
    port: parseInt(process.env.SMTP_PORT, 10) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER ? {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    } : undefined,
  });
  await transport.sendMail({
    from: process.env.EMAIL_FROM || 'noreply@live.local',
    to, subject, text, html,
  });
  return { sent: true };
}

async function sendEmailSendgrid({ to, subject, text, html }) {
  const sgMail = require('@sendgrid/mail');
  sgMail.setApiKey(process.env.SENDGRID_API_KEY);
  await sgMail.send({
    to, from: process.env.EMAIL_FROM || 'noreply@live.local',
    subject, text, html,
  });
  return { sent: true };
}

async function sendEmailSes({ to, subject, text, html }) {
  const { SESClient, SendEmailCommand } = await import('@aws-sdk/client-ses');
  const client = new SESClient({ region: process.env.AWS_REGION || 'us-east-1' });
  await client.send(new SendEmailCommand({
    Source: process.env.EMAIL_FROM || 'noreply@live.local',
    Destination: { ToAddresses: [to] },
    Message: {
      Subject: { Data: subject },
      Body: { Text: { Data: text }, ...(html ? { Html: { Data: html } } : {}) },
    },
  }));
  return { sent: true };
}

async function sendEmail(opts) {
  try {
    switch (BACKEND) {
      case 'smtp': return await sendEmailSmtp(opts);
      case 'sendgrid': return await sendEmailSendgrid(opts);
      case 'ses': return await sendEmailSes(opts);
      default: return sendEmailNone();
    }
  } catch (e) {
    log.warn({ err: e.message, backend: BACKEND, to: opts.to }, 'email send failed');
    return { sent: false, error: e.message };
  }
}

module.exports = { sendEmail, BACKEND };
