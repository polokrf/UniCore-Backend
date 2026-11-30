import nodemailer from 'nodemailer'
import config from '../config';


const transporter = nodemailer.createTransport({
  service: 'gmail',
  pool: true,
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
  auth: {
    user: config.smtp_user,
    pass: config.smtp_password
  },
});

// No startup verification intentionally: a bad SMTP password must not fail boot.
export default transporter
