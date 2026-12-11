const nodemailer = require('nodemailer');

/**
 * Helper to get the canonical sender identity.
 * Gmail SMTP requires the From address to match the authenticated user account (aruviembroidery@gmail.com).
 * Mismatched From headers cause SPF/DKIM/DMARC alignment failure and SPAM routing.
 */
function getSenderEmail() {
  return (process.env.SMTP_USER || 'aruviembroidery@gmail.com').toLowerCase().trim();
}

function getSenderName() {
  return (process.env.EMAIL_FROM_NAME || 'Aruvi Embroidery').trim();
}

function getSenderHeader() {
  return `"${getSenderName()}" <${getSenderEmail()}>`;
}

function getTransporter() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(process.env.SMTP_PORT || '587');
  const user = getSenderEmail();
  const pass = process.env.SMTP_PASS;

  if (!user || !pass || pass === 'YOUR_GMAIL_APP_PASSWORD' || pass === 'your_smtp_password' || user === 'your_smtp_user') {
    return null; // SMTP credentials not configured
  }

  const isSecure = process.env.SMTP_SECURE === 'true' || port === 465;

  return nodemailer.createTransport({
    host,
    port,
    secure: isSecure,
    requireTLS: !isSecure, // Enforce STARTTLS for port 587
    auth: {
      user,
      pass
    }
  });
}

/**
 * 1. Test SMTP Connection
 */
async function testSmtpConnection() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(process.env.SMTP_PORT || '587');
  const user = getSenderEmail();
  const pass = process.env.SMTP_PASS;

  if (!user || !pass || pass === 'YOUR_GMAIL_APP_PASSWORD' || pass === 'your_smtp_password' || user === 'your_smtp_user') {
    return {
      success: false,
      message: 'Gmail App Password (SMTP_PASS) is not configured in backend environment (.env file).'
    };
  }

  const isSecure = process.env.SMTP_SECURE === 'true' || port === 465;

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: isSecure,
    requireTLS: !isSecure,
    auth: { user, pass }
  });

  try {
    await transporter.verify();
    return {
      success: true,
      message: `Gmail SMTP connection and authentication successful! (Server: ${host}:${port}, User: ${user})`
    };
  } catch (err) {
    console.error('[SMTP Test Error]:', err.message);
    return {
      success: false,
      message: `Gmail SMTP Authentication Failed: ${err.message}`
    };
  }
}

/**
 * 2. Send New Design Email
 */
async function sendNewDesignEmail(design, recipientEmail = null) {
  try {
    const transporter = getTransporter();
    const from = getSenderHeader();
    const appUrl = process.env.APP_URL || process.env.SITE_URL || 'http://localhost:3000';
    const recipient = recipientEmail || getSenderEmail();

    const title = design.title || 'New Embroidery Design';
    const formats = design.formats || 'DST';
    const price = parseFloat(design.sale_price || design.price || 45).toFixed(2);
    const designUrl = `${appUrl}/design/${design.slug || design.id}`;

    if (!transporter) {
      console.log(`[Email Notice] SMTP not configured. Skipped sending New Design email for "${title}".`);
      return { success: false, simulated: true, message: 'SMTP credentials not configured.' };
    }

    const mailOptions = {
      from,
      replyTo: from,
      to: recipient,
      subject: `New Embroidery Design Added – Aruvi Embroidery`,
      text: `Hello,\n\nA new embroidery design has been added to Aruvi Embroidery.\n\nDesign:\n${title}\n\nAvailable formats:\n${formats}\n\nPrice:\n₹${price}\n\nYou can view the new design on our website:\n${designUrl}\n\nRegards,\nAruvi Embroidery\nWhere Threads Tell Stories`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
          <div style="background: #231815; color: #FFF; padding: 20px; text-align: center;">
            <h1 style="margin: 0; font-size: 1.6rem;">Aruvi Embroidery</h1>
            <p style="margin: 5px 0 0; font-size: 0.9rem; color: #E5C396; font-style: italic;">Where Threads Tell Stories</p>
          </div>
          <div style="padding: 24px;">
            <p>Hello,</p>
            <p>A new embroidery design has been added to Aruvi Embroidery.</p>
            <div style="background: #FAF6F0; border-left: 4px solid #A87C4F; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0 0 8px;"><strong>Design:</strong> ${title}</p>
              <p style="margin: 0 0 8px;"><strong>Available formats:</strong> ${formats}</p>
              <p style="margin: 0;"><strong>Price:</strong> ₹${price}</p>
            </div>
            <p><a href="${designUrl}" style="display: inline-block; background: #A87C4F; color: #FFF; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold;">View New Design</a></p>
            <p style="margin-top: 30px;">Regards,<br><strong>Aruvi Embroidery</strong><br><em>Where Threads Tell Stories</em></p>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    console.log(`✅ [New Design Email Sent] Sent for "${title}" to ${recipient}`);
    return { success: true };
  } catch (err) {
    console.error('[New Design Email Error]:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * 3. Send Design Update Email
 */
async function sendDesignUpdateEmail(design, recipientEmail = null) {
  try {
    const transporter = getTransporter();
    const from = getSenderHeader();
    const appUrl = process.env.APP_URL || process.env.SITE_URL || 'http://localhost:3000';
    const recipient = recipientEmail || getSenderEmail();

    const title = design.title || 'AED 01';
    const designUrl = `${appUrl}/design/${design.slug || design.id}`;

    if (!transporter) {
      console.log(`[Email Notice] SMTP not configured. Skipped sending Design Update email for "${title}".`);
      return { success: false, simulated: true, message: 'SMTP credentials not configured.' };
    }

    const mailOptions = {
      from,
      replyTo: from,
      to: recipient,
      subject: `Design Updated – ${title}`,
      text: `Hello,\n\nThe embroidery design ${title} has been updated on Aruvi Embroidery.\n\nPlease visit our website to view the latest information:\n${designUrl}\n\nRegards,\nAruvi Embroidery\nWhere Threads Tell Stories`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
          <div style="background: #231815; color: #FFF; padding: 20px; text-align: center;">
            <h1 style="margin: 0; font-size: 1.6rem;">Aruvi Embroidery</h1>
            <p style="margin: 5px 0 0; font-size: 0.9rem; color: #E5C396; font-style: italic;">Where Threads Tell Stories</p>
          </div>
          <div style="padding: 24px;">
            <p>Hello,</p>
            <p>The embroidery design <strong>${title}</strong> has been updated on Aruvi Embroidery.</p>
            <p>Please visit our website to view the latest information.</p>
            <p><a href="${designUrl}" style="display: inline-block; background: #A87C4F; color: #FFF; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold;">View Design</a></p>
            <p style="margin-top: 30px;">Regards,<br><strong>Aruvi Embroidery</strong><br><em>Where Threads Tell Stories</em></p>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    console.log(`✅ [Design Update Email Sent] Sent for "${title}" to ${recipient}`);
    return { success: true };
  } catch (err) {
    console.error('[Design Update Email Error]:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * 4. Send Successful Purchase Email (Transactional Email)
 * MUST ONLY be called AFTER server-side Razorpay signature verification and successful order completion.
 */
async function sendPurchaseConfirmationEmail(order) {
  try {
    const transporter = getTransporter();
    const from = getSenderHeader();
    const appUrl = process.env.APP_URL || process.env.SITE_URL || 'http://localhost:3000';

    const customerName = order.guest_name || order.user_name || 'Customer';
    const customerEmail = order.guest_email || order.user_email || 'customer@aruviembroidery.com';

    let designName = 'Embroidery Design';
    if (order.items && order.items.length > 0) {
      designName = order.items.map(i => i.display_title || i.title).join(', ');
    }

    const orderId = order.order_number || `AE-${order.id}`;
    const amount = parseFloat(order.final_amount || 0).toFixed(2);
    const downloadUrl = `${appUrl}/account/downloads`;

    if (!transporter) {
      console.log(`[Email Simulation Notice] Purchase email simulated for Order ${orderId} to ${customerEmail}. SMTP credentials missing.`);
      return { success: false, simulated: true, message: 'SMTP credentials not configured.' };
    }

    const orderAddr = (order.shipping_address || order.user_address || order.address || '').trim();

    const Setting = require('../models/Setting');
    let tutorialText = null;
    try {
      tutorialText = await Setting.get('how_to_download_tutorial');
    } catch (_) {}

    const defaultSteps = [
      '1. After successful payment, go to My Account -> My Orders.',
      '2. Tap on your order to open the order details.',
      '3. Tap the "Download" button next to each design.',
      '4. The ZIP file will be saved to your phone or computer\'s Downloads folder.',
      '5. Open the ZIP and use the DST/PES/JEF/EXP file in your embroidery machine software.',
      'Need help? Contact us anytime from the Contact page.'
    ];

    const tutorialHtml = (tutorialText && tutorialText.trim())
      ? tutorialText.trim().split('\n').map(l => l.trim()).filter(Boolean).map(l => `<p style="margin: 0 0 6px 0;">${l}</p>`).join('')
      : `
        <ol style="margin: 0 0 10px 0; padding-left: 20px; font-size: 0.9rem; color: #4A3B32; line-height: 1.6;">
          <li style="margin-bottom: 4px;">After successful payment, go to <strong>My Account &rarr; My Orders</strong>.</li>
          <li style="margin-bottom: 4px;">Tap on your order to open the order details.</li>
          <li style="margin-bottom: 4px;">Tap the <strong>"Download"</strong> button next to each design.</li>
          <li style="margin-bottom: 4px;">The ZIP file will be saved to your phone or computer's <strong>Downloads</strong> folder.</li>
          <li style="margin-bottom: 4px;">Open the ZIP and use the <strong>DST/PES/JEF/EXP</strong> file in your embroidery machine software.</li>
        </ol>
        <p style="margin: 0; font-size: 0.85rem; color: #776A62;">Need help? <a href="${appUrl}/contact" style="color: #A93226; text-decoration: underline;">Contact us anytime from the Contact page</a>.</p>
      `;

    const tutorialPlain = (tutorialText && tutorialText.trim())
      ? tutorialText.trim()
      : defaultSteps.join('\n');

    const mailOptions = {
      from,
      replyTo: from,
      to: customerEmail,
      subject: `Order Confirmation #${orderId} – Aruvi Embroidery`,
      text: `Hello ${customerName},\n\nThank you for your purchase from Aruvi Embroidery.\n\nYou have successfully purchased:\n${designName}\n\nYour payment has been successfully received.\n\nYour purchased design is now available for download from your account.\n\nDownload Link:\n${downloadUrl}\n\nOrder ID: ${orderId}\nAmount: ₹${amount}\nPayment Status: Paid${orderAddr ? `\nStudio / Address:\n${orderAddr}` : ''}\n\nHow to Download Your Files:\n${tutorialPlain}\n\nRegards,\nAruvi Embroidery\nWhere Threads Tell Stories`,
      html: `
        <div style="font-family: Arial, sans-serif; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; overflow: hidden;">
          <div style="background: #231815; color: #FFF; padding: 20px; text-align: center;">
            <h1 style="margin: 0; font-size: 1.6rem;">Aruvi Embroidery</h1>
            <p style="margin: 5px 0 0; font-size: 0.9rem; color: #E5C396; font-style: italic;">Where Threads Tell Stories</p>
          </div>
          <div style="padding: 24px;">
            <p>Hello ${customerName},</p>
            <p>Thank you for your purchase from Aruvi Embroidery.</p>
            <p>You have successfully purchased:</p>
            <h3 style="color: #231815; margin: 10px 0;">${designName}</h3>
            <p>Your payment has been successfully received.</p>
            <p>Your purchased design is now available for download from your account.</p>

            <div style="background: #FAF6F0; border-left: 4px solid #2E7D32; padding: 15px; margin: 20px 0; border-radius: 4px;">
              <p style="margin: 0 0 6px;"><strong>Order ID:</strong> ${orderId}</p>
              <p style="margin: 0 0 6px;"><strong>Amount:</strong> ₹${amount}</p>
              <p style="margin: 0 0 6px;"><strong>Payment Status:</strong> <span style="color: #2E7D32; font-weight: bold;">Paid</span></p>
              ${orderAddr ? `<p style="margin: 0;"><strong>Studio / Address:</strong> ${orderAddr}</p>` : ''}
            </div>

            <div style="background: #FDF9F5; border: 1px solid #EFE4D6; border-radius: 6px; padding: 16px; margin: 20px 0;">
              <h4 style="margin: 0 0 10px 0; color: #231815; font-size: 1rem;">How to Download Your Files</h4>
              ${tutorialHtml}
            </div>

            <p><a href="${downloadUrl}" style="display: inline-block; background: #2E7D32; color: #FFF; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">Open My Downloads</a></p>

            <p style="margin-top: 30px;">Regards,<br><strong>Aruvi Embroidery</strong><br><em>Where Threads Tell Stories</em></p>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);
    console.log(`✅ [Purchase Email Sent] Confirmation sent for Order #${orderId} to ${customerEmail}`);
    return { success: true };
  } catch (err) {
    console.error('[Purchase Email Error]:', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * 5. Send Promotional Campaign Email to Individual Recipient
 * Includes RFC 2369 / RFC 8058 compliant List-Unsubscribe headers & visible unsubscribe link.
 */
async function sendCampaignEmail({ to, toName, subject, htmlBody, unsubscribeUrl }) {
  try {
    const transporter = getTransporter();
    const fromHeader = getSenderHeader();
    const appUrl = process.env.APP_URL || process.env.SITE_URL || 'http://localhost:3000';

    if (!transporter) {
      const errMsg = 'Gmail SMTP credentials (SMTP_PASS) not configured in backend environment. Please set a 16-character Google App Password in .env file.';
      console.error(`❌ [SMTP Config Error] ${errMsg}`);
      return { success: false, error: errMsg };
    }

    const cleanName = toName || 'Valued Customer';
    const finalUnsubUrl = unsubscribeUrl || `${appUrl}/unsubscribe?email=${encodeURIComponent(to)}`;

    // Wrap body content with professional branding & RFC-compliant unsubscribe footer
    const fullHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${subject}</title>
      </head>
      <body style="margin:0; padding:0; background-color:#F7F3EC; font-family:'Helvetica Neue', Helvetica, Arial, sans-serif; color:#231815;">
        <table border="0" cellpadding="0" cellspacing="0" width="100%" style="background-color:#F7F3EC; padding: 20px 0;">
          <tr>
            <td align="center">
              <table border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px; background-color:#FFFFFF; border-radius:12px; overflow:hidden; box-shadow:0 4px 15px rgba(0,0,0,0.06); border:1px solid #E8E0D5;">
                <!-- Header -->
                <tr>
                  <td align="center" style="background-color:#231815; padding: 25px 20px;">
                    <h1 style="color:#FFFFFF; font-size:1.6rem; margin:0; font-family:Georgia, serif; letter-spacing:1px;">Aruvi Embroidery</h1>
                    <p style="color:#E5C396; font-size:0.85rem; margin:4px 0 0 0; font-style:italic;">Where Threads Tell Stories</p>
                  </td>
                </tr>
                <!-- Body Content -->
                <tr>
                  <td style="padding: 30px 28px; line-height:1.6; font-size:0.95rem; color:#231815;">
                    ${htmlBody}
                  </td>
                </tr>
                <!-- Footer -->
                <tr>
                  <td align="center" style="background-color:#FAF6F0; padding: 20px 28px; border-top:1px solid #E8E0D5; font-size:0.78rem; color:#776A62;">
                    <p style="margin:0 0 6px 0; font-weight:bold;">Aruvi Embroidery Studio</p>
                    <p style="margin:0 0 8px 0;"><a href="mailto:aruviembroidery@gmail.com" style="color:#B8402A; text-decoration:none;">aruviembroidery@gmail.com</a></p>
                    <p style="margin:8px 0 0 0; font-size:0.75rem; color:#998C82;">
                      You are receiving this email because you opted in to marketing announcements from Aruvi Embroidery.<br>
                      <a href="${finalUnsubUrl}" style="color:#776A62; text-decoration:underline;">Unsubscribe from promotional emails</a>
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;

    // Strip HTML for clean plain text fallback
    let plainText = htmlBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    plainText += `\n\n---\nUnsubscribe from promotional emails: ${finalUnsubUrl}`;

    const mailOptions = {
      from: fromHeader,
      replyTo: fromHeader,
      to: to,
      subject: subject,
      text: plainText,
      html: fullHtml,
      headers: {
        'List-Unsubscribe': `<${finalUnsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
      }
    };

    await transporter.sendMail(mailOptions);
    console.log(`✅ [Campaign Email Sent] To: ${to} | Subject: "${subject}"`);
    return { success: true };
  } catch (err) {
    console.error(`❌ [Campaign Email Error] To: ${to} | Error: ${err.message}`);
    return { success: false, error: err.message };
  }
}

module.exports = {
  getSenderEmail,
  getSenderName,
  getSenderHeader,
  testSmtpConnection,
  sendNewDesignEmail,
  sendDesignUpdateEmail,
  sendPurchaseConfirmationEmail,
  sendCampaignEmail
};


