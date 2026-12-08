import crypto from 'node:crypto';

export const ACTIVATION_EXPIRY_MINUTES = 15;
export const ACTIVATION_EXPIRY_MS = ACTIVATION_EXPIRY_MINUTES * 60 * 1000;
export const SHOP_REGISTRATION_SUBJECT = 'Welcome to NexPOS – Your Shop Account is Ready!';
export const PASSWORD_RESET_SUBJECT = 'Reset Your NexPOS Password';
export const WELCOME_EMAIL_SUBJECT = 'Welcome to NexPOS – Your Account is Ready!';
export const USER_ACTIVATION_SUBJECT = 'Welcome to NexPOS – Set Your Password & Activate Account';
export const PASSWORD_CHANGED_NOTICE_SUBJECT = 'NexPOS Security Notice – Your Password Was Updated';

export function formatRoleDisplay(role = '') {
  const map = {
    superadmin: 'Super Admin',
    shopadmin: 'Shop Admin',
    admin: 'Admin',
    manager: 'Store Manager',
    cashier: 'Cashier',
    waiter: 'Waiter',
    kitchen: 'Kitchen Staff',
    accountant: 'Accountant',
    inventory: 'Inventory Keeper',
    storekeeper: 'Store Keeper',
    staff: 'Staff',
  };
  const key = String(role || '').toLowerCase().trim();
  return map[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Staff');
}

let customEmailTransport = null;

/**
 * Registers an optional custom email transport (used in automated tests or custom mailers).
 */
export function setCustomEmailTransport(transportFn) {
  customEmailTransport = typeof transportFn === 'function' ? transportFn : null;
}

/**
 * Generates a cryptographically secure, single-use activation token and SHA-256 hash.
 */
export function generateActivationToken(ttlMs = ACTIVATION_EXPIRY_MS) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashActivationToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);
  return { rawToken, tokenHash, expiresAt };
}

export function hashActivationToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

export function resolveAppBaseUrl() {
  const explicit = (process.env.FRONTEND_URL || process.env.APP_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const clientUrls = (process.env.CLIENT_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  return clientUrls[0] || 'http://localhost:5173';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildShopRegistrationEmail({
  shopName,
  shopId,
  branch,
  adminName,
  adminEmail,
  loginUrl,
  activationUrl,
  supportEmail,
  supportPhone,
}) {
  const safeShopName = escapeHtml(shopName);
  const safeShopId = escapeHtml(shopId);
  const safeBranch = escapeHtml(branch || 'Main Branch');
  const safeAdminName = escapeHtml(adminName || 'Shop Administrator');
  const safeAdminEmail = escapeHtml(adminEmail);
  const safeLoginUrl = escapeHtml(loginUrl);
  const safeActivationUrl = escapeHtml(activationUrl);
  const safeSupportEmail = escapeHtml(supportEmail || 'support@nexpos.com');
  const safeSupportPhone = escapeHtml(supportPhone || '+91 80000 00000');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(SHOP_REGISTRATION_SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <!-- Header -->
          <tr>
            <td style="background-color:#0f172a;padding:22px 28px;border-bottom:3px solid #f97316;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">Nex<span style="color:#f97316;">POS</span></span>
                    <div style="font-size:12px;color:#94a3b8;margin-top:3px;">Multi-Tenant Restaurant &amp; Retail POS Platform</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 10px 0;font-size:20px;font-weight:700;color:#0f172a;">Welcome to NexPOS, ${safeAdminName}!</h1>
              <p style="margin:0 0 18px 0;font-size:14px;line-height:1.6;color:#475569;">
                Your new store workspace has been provisioned and your Shop Administrator account is ready for activation. Review your store registration details below and set your password to sign in.
              </p>

              <!-- Shop Details Card -->
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:22px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;margin-bottom:10px;">
                      Registered Shop Details
                    </div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="4" style="font-size:13px;">
                      <tr>
                        <td style="color:#64748b;width:140px;">Shop Name:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeShopName}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Shop ID:</td>
                        <td style="font-family:monospace;font-weight:600;color:#7e22ce;">${safeShopId}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Branch Name:</td>
                        <td style="font-weight:500;color:#0f172a;">${safeBranch}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Admin Name:</td>
                        <td style="font-weight:500;color:#0f172a;">${safeAdminName}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Admin Email:</td>
                        <td style="font-family:monospace;font-weight:500;color:#0f172a;">${safeAdminEmail}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Login URL:</td>
                        <td><a href="${safeLoginUrl}" style="color:#ea580c;text-decoration:none;font-weight:500;">${safeLoginUrl}</a></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <!-- Activation CTA -->
              <div style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:18px 20px;margin-bottom:22px;">
                <div style="font-size:14px;font-weight:700;color:#9a3412;margin-bottom:6px;">
                  Step 1: Set Up Your Password &amp; Activate Account
                </div>
                <p style="margin:0 0 14px 0;font-size:13px;line-height:1.5;color:#7c2d12;">
                  Click the button below to create your password and activate your Shop Admin account. For your security, no password is included in this email and this single-use link expires in <strong>${ACTIVATION_EXPIRY_MINUTES} minutes</strong>.
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="border-radius:6px;background-color:#f97316;">
                      <a href="${safeActivationUrl}" style="display:inline-block;padding:11px 22px;font-size:13px;font-weight:700;color:#ffffff;text-decoration:none;">
                        Set Password &amp; Activate Account
                      </a>
                    </td>
                  </tr>
                </table>
                <p style="margin:12px 0 0 0;font-size:11px;color:#9a3412;word-break:break-all;">
                  If the button does not work, copy and paste this link:<br />
                  <a href="${safeActivationUrl}" style="color:#ea580c;">${safeActivationUrl}</a>
                </p>
              </div>

              <!-- Next Steps & Support -->
              <p style="margin:0 0 12px 0;font-size:13px;line-height:1.6;color:#475569;">
                Once activated, sign in at <a href="${safeLoginUrl}" style="color:#ea580c;font-weight:600;text-decoration:none;">${safeLoginUrl}</a> using your registered email (<strong>${safeAdminEmail}</strong>) and your newly created password.
              </p>
              <div style="border-top:1px solid #e2e8f0;padding-top:16px;margin-top:18px;font-size:12px;color:#64748b;line-height:1.6;">
                <strong style="color:#334155;">Need assistance?</strong><br />
                Contact NexPOS Support at <a href="mailto:${safeSupportEmail}" style="color:#ea580c;text-decoration:none;">${safeSupportEmail}</a> or ${safeSupportPhone}.<br />
                If this activation link expires before you use it, ask your Platform Super Admin to click <em>Resend Registration Email</em>.
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#f1f5f9;padding:14px 28px;font-size:11px;color:#64748b;text-align:center;border-top:1px solid #e2e8f0;">
              &copy; ${new Date().getFullYear()} NexPOS Platform. All rights reserved.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Welcome to NexPOS, ${adminName || 'Shop Administrator'}!`,
    '',
    'Your new shop account is ready for activation.',
    `Shop Name: ${shopName}`,
    `Shop ID: ${shopId}`,
    `Branch Name: ${branch || 'Main Branch'}`,
    `Registered Admin Name: ${adminName || 'Shop Administrator'}`,
    `Admin Email: ${adminEmail}`,
    `Login URL: ${loginUrl}`,
    '',
    `Create your password and activate your account (single-use link, expires in ${ACTIVATION_EXPIRY_MINUTES} minutes):`,
    activationUrl,
    '',
    `Support: ${supportEmail || 'support@nexpos.com'} | ${supportPhone || '+91 80000 00000'}`,
  ].join('\n');

  return { subject: SHOP_REGISTRATION_SUBJECT, html, text };
}

/**
 * Dispatches transactional email via Resend API (or custom configured transport).
 * Never throws; always returns a structured delivery status object.
 */
export async function sendEmail({ to, subject, html, text, idempotencyKey }) {
  if (!to || !String(to).includes('@')) {
    return { success: false, status: 'failed', error: 'Invalid recipient email address.' };
  }

  if (customEmailTransport) {
    try {
      const result = await customEmailTransport({ to, subject, html, text, idempotencyKey });
      if (result && result.success === false) {
        return {
          success: false,
          status: 'failed',
          error: result.error || 'Email delivery failed.',
        };
      }
      return {
        success: true,
        status: 'sent',
        messageId: result?.messageId || result?.id || `mock_${Date.now()}`,
        sentAt: new Date(),
      };
    } catch (err) {
      return { success: false, status: 'failed', error: err.message || 'Custom email transport error.' };
    }
  }

  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const fromAddress = (process.env.EMAIL_FROM || process.env.RESEND_FROM_EMAIL || '').trim();

  if (!resendApiKey) {
    return {
      success: false,
      status: 'failed',
      error: 'Email service not configured: RESEND_API_KEY is missing in backend environment variables.',
    };
  }

  if (!fromAddress) {
    return {
      success: false,
      status: 'failed',
      error: 'Email sender not configured: EMAIL_FROM (verified sending domain) is missing in backend environment variables.',
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey) } : {}),
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [String(to).trim()],
        subject,
        html,
        text,
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        success: false,
        status: 'failed',
        error: data?.message || data?.error || `Resend API rejected delivery (HTTP ${response.status}).`,
      };
    }

    return {
      success: true,
      status: 'sent',
      messageId: data?.id || '',
      sentAt: new Date(),
    };
  } catch (err) {
    return {
      success: false,
      status: 'failed',
      error: err.message || 'Network error while sending email via Resend.',
    };
  }
}

export async function sendShopRegistrationEmail({
  shop,
  adminName,
  adminEmail,
  activationToken,
  idempotencyKey,
}) {
  const baseUrl = resolveAppBaseUrl();
  const loginUrl = `${baseUrl}/login`;
  const activationUrl = `${baseUrl}/activate-account?token=${encodeURIComponent(activationToken)}`;
  const supportEmail = (process.env.SUPPORT_EMAIL || 'support@nexpos.com').trim();
  const supportPhone = (process.env.SUPPORT_PHONE || '+91 80000 00000').trim();

  const { subject, html, text } = buildShopRegistrationEmail({
    shopName: shop.name,
    shopId: shop.shopId,
    branch: shop.branch || 'Main Branch',
    adminName,
    adminEmail,
    loginUrl,
    activationUrl,
    supportEmail,
    supportPhone,
  });

  return sendEmail({
    to: adminEmail,
    subject,
    html,
    text,
    idempotencyKey,
  });
}

export function buildPasswordResetEmail({
  name,
  email,
  role,
  shopName,
  resetUrl,
  loginUrl,
  supportEmail,
  supportPhone,
}) {
  const safeName = escapeHtml(name || 'User');
  const safeEmail = escapeHtml(email);
  const safeRole = escapeHtml(role || 'User');
  const safeShopName = escapeHtml(shopName || 'NexPOS');
  const safeResetUrl = escapeHtml(resetUrl);
  const safeLoginUrl = escapeHtml(loginUrl);
  const safeSupportEmail = escapeHtml(supportEmail || 'support@nexpos.com');
  const safeSupportPhone = escapeHtml(supportPhone || '+91 80000 00000');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(PASSWORD_RESET_SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:22px 28px;border-bottom:3px solid #f97316;">
              <span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">Nex<span style="color:#f97316;">POS</span></span>
              <div style="font-size:12px;color:#94a3b8;margin-top:3px;">Account Security &amp; Password Reset</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 10px 0;font-size:20px;font-weight:700;color:#0f172a;">Reset Your Password</h1>
              <p style="margin:0 0 18px 0;font-size:14px;line-height:1.6;color:#475569;">
                Hello ${safeName}, we received a request to reset the password for your NexPOS account.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:22px;">
                <tr>
                  <td style="padding:14px 18px;">
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="4" style="font-size:13px;">
                      <tr>
                        <td style="color:#64748b;width:120px;">Account Email:</td>
                        <td style="font-family:monospace;font-weight:600;color:#0f172a;">${safeEmail}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Store / Scope:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeShopName}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Role:</td>
                        <td style="font-weight:500;color:#0f172a;text-transform:capitalize;">${safeRole}</td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:18px 20px;margin-bottom:20px;">
                <p style="margin:0 0 14px 0;font-size:13px;line-height:1.5;color:#7c2d12;">
                  Click the button below to create a new password. For your security, this single-use link expires in <strong>${ACTIVATION_EXPIRY_MINUTES} minutes</strong>.
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="border-radius:6px;background-color:#f97316;">
                      <a href="${safeResetUrl}" style="display:inline-block;padding:11px 22px;font-size:13px;font-weight:700;color:#ffffff;text-decoration:none;">
                        Reset Password
                      </a>
                    </td>
                  </tr>
                </table>
                <p style="margin:12px 0 0 0;font-size:11px;color:#9a3412;word-break:break-all;">
                  If the button does not work, copy and paste this link:<br />
                  <a href="${safeResetUrl}" style="color:#ea580c;">${safeResetUrl}</a>
                </p>
              </div>

              <p style="margin:0 0 12px 0;font-size:12px;line-height:1.6;color:#64748b;">
                If you did not request a password reset, you can safely ignore this email—your existing password remains unchanged. You can sign in anytime at <a href="${safeLoginUrl}" style="color:#ea580c;text-decoration:none;">${safeLoginUrl}</a>.
              </p>
              <div style="border-top:1px solid #e2e8f0;padding-top:14px;margin-top:16px;font-size:12px;color:#64748b;">
                Support: <a href="mailto:${safeSupportEmail}" style="color:#ea580c;text-decoration:none;">${safeSupportEmail}</a> | ${safeSupportPhone}
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Hello ${name || 'User'},`,
    '',
    'We received a request to reset your NexPOS password.',
    `Account Email: ${email}`,
    `Store: ${shopName || 'NexPOS'}`,
    `Role: ${role || 'User'}`,
    '',
    `Reset your password using this single-use link (expires in ${ACTIVATION_EXPIRY_MINUTES} minutes):`,
    resetUrl,
    '',
    `Login URL: ${loginUrl}`,
    `Support: ${supportEmail || 'support@nexpos.com'} | ${supportPhone || '+91 80000 00000'}`,
  ].join('\n');

  return { subject: PASSWORD_RESET_SUBJECT, html, text };
}

export async function sendPasswordResetEmail({ user, resetToken, idempotencyKey }) {
  const baseUrl = resolveAppBaseUrl();
  const loginUrl = `${baseUrl}/login`;
  const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
  const supportEmail = (process.env.SUPPORT_EMAIL || 'support@nexpos.com').trim();
  const supportPhone = (process.env.SUPPORT_PHONE || '+91 80000 00000').trim();

  const { subject, html, text } = buildPasswordResetEmail({
    name: user.name,
    email: user.email,
    role: user.role,
    shopName: user.shopName || (user.role === 'superadmin' ? 'Platform Central' : 'NexPOS'),
    resetUrl,
    loginUrl,
    supportEmail,
    supportPhone,
  });

  return sendEmail({
    to: user.email,
    subject,
    html,
    text,
    idempotencyKey,
  });
}

export function buildUserWelcomeEmail({
  name,
  email,
  roleLabel,
  shopName,
  branch,
  initialPassword = '',
  changePasswordUrl,
  loginUrl,
  supportEmail,
  supportPhone,
}) {
  const safeName = escapeHtml(name || 'Team Member');
  const safeEmail = escapeHtml(email);
  const safeRole = escapeHtml(roleLabel || 'Staff');
  const safeShopName = escapeHtml(shopName || 'NexPOS');
  const safeBranch = escapeHtml(branch || 'Main Branch');
  const hasInitialPassword = typeof initialPassword === 'string' && initialPassword.length > 0;
  const safeInitialPassword = hasInitialPassword ? escapeHtml(initialPassword) : '';
  const safeChangePasswordUrl = escapeHtml(changePasswordUrl || loginUrl);
  const safeLoginUrl = escapeHtml(loginUrl);
  const safeSupportEmail = escapeHtml(supportEmail || 'support@nexpos.com');
  const safeSupportPhone = escapeHtml(supportPhone || '+91 80000 00000');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(WELCOME_EMAIL_SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:22px 28px;border-bottom:3px solid #f97316;">
              <span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">Nex<span style="color:#f97316;">POS</span></span>
              <div style="font-size:12px;color:#94a3b8;margin-top:3px;">Team Onboarding &amp; Store Workspace</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 10px 0;font-size:20px;font-weight:700;color:#0f172a;">Hello ${safeName},</h1>
              <p style="margin:0 0 12px 0;font-size:14px;line-height:1.6;color:#475569;">
                Welcome to <strong>${safeShopName}</strong>! We're happy to have you as part of our team. Your NexPOS account has been successfully created and is ready to use.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin:18px 0 22px 0;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;margin-bottom:10px;">
                      Your Account Details
                    </div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="5" style="font-size:13px;">
                      <tr>
                        <td style="color:#64748b;width:135px;">Name:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeName}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Email:</td>
                        <td style="font-family:monospace;font-weight:500;color:#0f172a;">${safeEmail}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Role:</td>
                        <td style="font-weight:600;color:#ea580c;">${safeRole}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Shop:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeShopName} (${safeBranch})</td>
                      </tr>
                      ${
                        hasInitialPassword
                          ? `<tr>
                        <td style="color:#64748b;">Initial Password:</td>
                        <td>
                          <span style="display:inline-block;padding:4px 10px;border-radius:5px;background-color:#fff7ed;border:1px solid #fdba74;font-family:monospace;font-size:14px;font-weight:700;letter-spacing:0.03em;color:#9a3412;">${safeInitialPassword}</span>
                        </td>
                      </tr>`
                          : ''
                      }
                      <tr>
                        <td style="color:#64748b;">Account Status:</td>
                        <td><span style="display:inline-block;padding:2px 8px;border-radius:4px;background-color:#ecfdf5;color:#047857;font-size:11px;font-weight:700;">Active</span></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:18px 20px;margin-bottom:20px;">
                <p style="margin:0 0 14px 0;font-size:13px;line-height:1.6;color:#7c2d12;">
                  ${
                    hasInitialPassword
                      ? 'You can now sign in to NexPOS using your registered email and initial password above. For security, please change your password after your first login.'
                      : 'You can sign in to NexPOS anytime using your registered email and password, or update your password below.'
                  }
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="border-radius:6px;background-color:#f97316;">
                      <a href="${safeChangePasswordUrl}" style="display:inline-block;padding:11px 22px;font-size:13px;font-weight:700;color:#ffffff;text-decoration:none;">
                        Change Password
                      </a>
                    </td>
                    <td style="width:12px;"></td>
                    <td style="border-radius:6px;border:1px solid #cbd5e1;background-color:#ffffff;">
                      <a href="${safeLoginUrl}" style="display:inline-block;padding:10px 18px;font-size:13px;font-weight:600;color:#0f172a;text-decoration:none;">
                        Sign In to NexPOS
                      </a>
                    </td>
                  </tr>
                </table>
              </div>

              <p style="margin:0 0 18px 0;font-size:12px;color:#64748b;word-break:break-all;">
                Login URL: <a href="${safeLoginUrl}" style="color:#ea580c;text-decoration:none;">${safeLoginUrl}</a><br />
                Change Password URL: <a href="${safeChangePasswordUrl}" style="color:#ea580c;text-decoration:none;">${safeChangePasswordUrl}</a>
              </p>

              <p style="margin:0 0 16px 0;font-size:13px;line-height:1.6;color:#475569;">
                We're excited to have you on board!<br />
                <strong>Best Regards,</strong><br />
                ${safeShopName} Team<br />
                <span style="font-size:11px;color:#94a3b8;">Powered by NexPOS</span>
              </p>

              <div style="border-top:1px solid #e2e8f0;padding-top:14px;font-size:12px;color:#64748b;">
                Need assistance? Contact <a href="mailto:${safeSupportEmail}" style="color:#ea580c;text-decoration:none;">${safeSupportEmail}</a> | ${safeSupportPhone}
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Hello ${name || 'Team Member'},`,
    '',
    `Welcome to ${shopName || 'NexPOS'}!`,
    "We're happy to have you as part of our team. Your NexPOS account has been successfully created.",
    '',
    'Your Account Details:',
    `Name: ${name || 'Team Member'}`,
    `Email: ${email}`,
    `Role: ${roleLabel || 'Staff'}`,
    `Shop: ${shopName || 'NexPOS'} (${branch || 'Main Branch'})`,
    ...(hasInitialPassword ? [`Initial Password: ${initialPassword}`] : []),
    'Account Status: Active',
    '',
    'For security, please change your password after your first login:',
    `Change Password: ${changePasswordUrl || loginUrl}`,
    `Login URL: ${loginUrl}`,
    '',
    "We're excited to have you on board!",
    `Best Regards, ${shopName || 'NexPOS'} Team (Powered by NexPOS)`,
    `Support: ${supportEmail || 'support@nexpos.com'} | ${supportPhone || '+91 80000 00000'}`,
  ].join('\n');

  return { subject: WELCOME_EMAIL_SUBJECT, html, text };
}

export async function sendUserWelcomeEmail({ user, shopName, initialPassword = '', idempotencyKey }) {
  const baseUrl = resolveAppBaseUrl();
  const loginUrl = `${baseUrl}/login`;
  const changePasswordUrl = `${baseUrl}/change-password`;
  const supportEmail = (process.env.SUPPORT_EMAIL || 'support@nexpos.com').trim();
  const supportPhone = (process.env.SUPPORT_PHONE || '+91 80000 00000').trim();
  const resolvedShopName = shopName || user.shopName || 'NexPOS';
  const roleLabel = formatRoleDisplay(user.role);

  const { subject, html, text } = buildUserWelcomeEmail({
    name: user.name,
    email: user.email,
    roleLabel,
    shopName: resolvedShopName,
    branch: user.branch || 'Main Branch',
    initialPassword,
    changePasswordUrl,
    loginUrl,
    supportEmail,
    supportPhone,
  });

  return sendEmail({
    to: user.email,
    subject,
    html,
    text,
    idempotencyKey,
  });
}

export function buildUserActivationEmail({
  name,
  email,
  roleLabel,
  shopName,
  branch,
  loginUrl,
  activationUrl,
  supportEmail,
  supportPhone,
}) {
  const safeName = escapeHtml(name || 'Team Member');
  const safeEmail = escapeHtml(email);
  const safeRole = escapeHtml(roleLabel || 'Staff');
  const safeShopName = escapeHtml(shopName || 'NexPOS');
  const safeBranch = escapeHtml(branch || 'Main Branch');
  const safeLoginUrl = escapeHtml(loginUrl);
  const safeActivationUrl = escapeHtml(activationUrl);
  const safeSupportEmail = escapeHtml(supportEmail || 'support@nexpos.com');
  const safeSupportPhone = escapeHtml(supportPhone || '+91 80000 00000');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(USER_ACTIVATION_SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:22px 28px;border-bottom:3px solid #f97316;">
              <span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">Nex<span style="color:#f97316;">POS</span></span>
              <div style="font-size:12px;color:#94a3b8;margin-top:3px;">Account Activation &amp; Password Setup</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 10px 0;font-size:20px;font-weight:700;color:#0f172a;">Hello ${safeName},</h1>
              <p style="margin:0 0 18px 0;font-size:14px;line-height:1.6;color:#475569;">
                Welcome to <strong>${safeShopName}</strong>! An administrator has invited you to join NexPOS as <strong>${safeRole}</strong>. Complete your setup by creating your personal password below.
              </p>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:20px;">
                <tr>
                  <td style="padding:16px 20px;">
                    <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;margin-bottom:10px;">
                      Account Summary
                    </div>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="4" style="font-size:13px;">
                      <tr>
                        <td style="color:#64748b;width:130px;">Name:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeName}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Email:</td>
                        <td style="font-family:monospace;font-weight:500;color:#0f172a;">${safeEmail}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Role:</td>
                        <td style="font-weight:600;color:#ea580c;">${safeRole}</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Shop:</td>
                        <td style="font-weight:600;color:#0f172a;">${safeShopName} (${safeBranch})</td>
                      </tr>
                      <tr>
                        <td style="color:#64748b;">Account Status:</td>
                        <td><span style="display:inline-block;padding:2px 8px;border-radius:4px;background-color:#fffbeb;color:#b45309;font-size:11px;font-weight:700;">Pending Activation</span></td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <div style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:18px 20px;margin-bottom:20px;">
                <p style="margin:0 0 14px 0;font-size:13px;line-height:1.5;color:#7c2d12;">
                  Click <strong>Set Password</strong> below to choose your password and activate your account. This single-use link expires in <strong>${ACTIVATION_EXPIRY_MINUTES} minutes</strong>.
                </p>
                <table role="presentation" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="border-radius:6px;background-color:#f97316;">
                      <a href="${safeActivationUrl}" style="display:inline-block;padding:11px 22px;font-size:13px;font-weight:700;color:#ffffff;text-decoration:none;">
                        Set Password &amp; Activate Account
                      </a>
                    </td>
                  </tr>
                </table>
                <p style="margin:12px 0 0 0;font-size:11px;color:#9a3412;word-break:break-all;">
                  If the button does not work, copy and paste this link:<br />
                  <a href="${safeActivationUrl}" style="color:#ea580c;">${safeActivationUrl}</a>
                </p>
              </div>

              <p style="margin:0 0 14px 0;font-size:12px;color:#64748b;word-break:break-all;">
                After activating your account, sign in anytime at <a href="${safeLoginUrl}" style="color:#ea580c;text-decoration:none;">${safeLoginUrl}</a>.
              </p>

              <p style="margin:0 0 16px 0;font-size:13px;line-height:1.6;color:#475569;">
                Best Regards,<br />
                ${safeShopName} Team<br />
                <span style="font-size:11px;color:#94a3b8;">Powered by NexPOS</span>
              </p>

              <div style="border-top:1px solid #e2e8f0;padding-top:14px;font-size:12px;color:#64748b;">
                Support: <a href="mailto:${safeSupportEmail}" style="color:#ea580c;text-decoration:none;">${safeSupportEmail}</a> | ${safeSupportPhone}
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Hello ${name || 'Team Member'},`,
    '',
    `Welcome to ${shopName || 'NexPOS'}!`,
    `Your NexPOS ${roleLabel || 'Staff'} account has been created and is waiting for password setup.`,
    `Email: ${email}`,
    `Shop: ${shopName || 'NexPOS'} (${branch || 'Main Branch'})`,
    'Account Status: Pending Activation',
    '',
    `Set your password and activate your account (single-use link, expires in ${ACTIVATION_EXPIRY_MINUTES} minutes):`,
    activationUrl,
    '',
    `Login URL: ${loginUrl}`,
    `Support: ${supportEmail || 'support@nexpos.com'} | ${supportPhone || '+91 80000 00000'}`,
  ].join('\n');

  return { subject: USER_ACTIVATION_SUBJECT, html, text };
}

export async function sendUserActivationEmail({ user, shopName, activationToken, idempotencyKey }) {
  const baseUrl = resolveAppBaseUrl();
  const loginUrl = `${baseUrl}/login`;
  const activationUrl = `${baseUrl}/activate-account?token=${encodeURIComponent(activationToken)}`;
  const supportEmail = (process.env.SUPPORT_EMAIL || 'support@nexpos.com').trim();
  const supportPhone = (process.env.SUPPORT_PHONE || '+91 80000 00000').trim();
  const resolvedShopName = shopName || user.shopName || 'NexPOS';
  const roleLabel = formatRoleDisplay(user.role);

  const { subject, html, text } = buildUserActivationEmail({
    name: user.name,
    email: user.email,
    roleLabel,
    shopName: resolvedShopName,
    branch: user.branch || 'Main Branch',
    loginUrl,
    activationUrl,
    supportEmail,
    supportPhone,
  });

  return sendEmail({
    to: user.email,
    subject,
    html,
    text,
    idempotencyKey,
  });
}

export function buildPasswordChangedNoticeEmail({
  name,
  email,
  shopName,
  roleLabel,
  loginUrl,
  supportEmail,
  supportPhone,
}) {
  const safeName = escapeHtml(name || 'Team Member');
  const safeEmail = escapeHtml(email);
  const safeShopName = escapeHtml(shopName || 'NexPOS');
  const safeRole = escapeHtml(roleLabel || 'Staff');
  const safeLoginUrl = escapeHtml(loginUrl);
  const safeSupportEmail = escapeHtml(supportEmail || 'support@nexpos.com');
  const safeSupportPhone = escapeHtml(supportPhone || '+91 80000 00000');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(PASSWORD_CHANGED_NOTICE_SUBJECT)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1e293b;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background-color:#0f172a;padding:22px 28px;border-bottom:3px solid #f97316;">
              <span style="font-size:22px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">Nex<span style="color:#f97316;">POS</span></span>
              <div style="font-size:12px;color:#94a3b8;margin-top:3px;">Account Security Notice</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <h1 style="margin:0 0 10px 0;font-size:18px;font-weight:700;color:#0f172a;">Your Password Was Updated</h1>
              <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#475569;">
                Hello ${safeName}, your store administrator updated the password for your <strong>${safeShopName}</strong> (${safeRole}) account (<code>${safeEmail}</code>).
              </p>
              <p style="margin:0 0 18px 0;font-size:13px;line-height:1.6;color:#475569;">
                For your security, passwords are never sent by email. You can sign in using the new password provided by your administrator, or use <strong>Forgot Password</strong> on the login screen to set your own password anytime.
              </p>
              <p style="margin:0 0 18px 0;font-size:12px;color:#64748b;">
                Login URL: <a href="${safeLoginUrl}" style="color:#ea580c;text-decoration:none;">${safeLoginUrl}</a>
              </p>
              <div style="border-top:1px solid #e2e8f0;padding-top:14px;font-size:12px;color:#64748b;">
                If you weren't expecting this change, contact your administrator or <a href="mailto:${safeSupportEmail}" style="color:#ea580c;text-decoration:none;">${safeSupportEmail}</a> | ${safeSupportPhone}
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `Hello ${name || 'Team Member'},`,
    '',
    `An administrator updated the password for your ${shopName || 'NexPOS'} (${roleLabel || 'Staff'}) account (${email}).`,
    'For security, the password is not included in this email.',
    `Login URL: ${loginUrl}`,
    `Support: ${supportEmail || 'support@nexpos.com'} | ${supportPhone || '+91 80000 00000'}`,
  ].join('\n');

  return { subject: PASSWORD_CHANGED_NOTICE_SUBJECT, html, text };
}

export async function sendPasswordChangedNoticeEmail({ user, shopName, idempotencyKey }) {
  const baseUrl = resolveAppBaseUrl();
  const loginUrl = `${baseUrl}/login`;
  const supportEmail = (process.env.SUPPORT_EMAIL || 'support@nexpos.com').trim();
  const supportPhone = (process.env.SUPPORT_PHONE || '+91 80000 00000').trim();
  const resolvedShopName = shopName || user.shopName || 'NexPOS';
  const roleLabel = formatRoleDisplay(user.role);

  const { subject, html, text } = buildPasswordChangedNoticeEmail({
    name: user.name,
    email: user.email,
    shopName: resolvedShopName,
    roleLabel,
    loginUrl,
    supportEmail,
    supportPhone,
  });

  return sendEmail({
    to: user.email,
    subject,
    html,
    text,
    idempotencyKey,
  });
}
