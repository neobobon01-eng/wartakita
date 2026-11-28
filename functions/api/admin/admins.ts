import { isSameOriginRequest } from '../_utils/origin';

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyAdmin(context: any) {
  const cookie = context.request.headers.get('Cookie') || '';
  const token = cookie.split(';').map((x: string) => x.trim())
    .find((x: string) => x.startsWith('wk_admin_session='))?.slice('wk_admin_session='.length);
  if (!token) return null;
  return await context.env.DB.prepare(`
    SELECT a.id, a.username, a.is_active
    FROM admin_sessions s
    INNER JOIN admins a ON a.id = s.admin_id
    WHERE s.session_token_hash = ? AND s.expires_at > CURRENT_TIMESTAMP AND a.is_active = 1
    LIMIT 1
  `).bind(await sha256(token)).first<any>();
}

async function derivePassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, material, 256);
  const hex = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2_sha256$100000$${hex(salt)}$${hex(new Uint8Array(bits))}`;
}

async function requireSuperAdmin(context: any) {
  const admin = await verifyAdmin(context);
  if (!admin) return { error: json({ success: false, message: 'Sesi admin tidak valid.' }, 401) };
  if (admin.username !== 'Agusto') return { error: json({ success: false, message: 'Hanya Super Admin yang boleh mengelola akun admin.' }, 403) };
  return { admin };
}

export async function onRequestGet(context: any) {
  try {
    const auth = await requireSuperAdmin(context);
    if (auth.error) return auth.error;
    const result = await context.env.DB.prepare(`
      SELECT id, username, full_name, is_active, created_at
      FROM admins ORDER BY id ASC
    `).all();
    return json({ success: true, admins: result.results || [] });
  } catch (error) {
    console.error('ADMIN ACCOUNTS GET ERROR:', error);
    return json({ success: false, message: 'Gagal mengambil daftar admin.' }, 500);
  }
}

export async function onRequestPost(context: any) {
  if (!isSameOriginRequest(context.request)) return json({ success: false, message: 'Asal permintaan tidak diizinkan.' }, 403);
  try {
    const auth = await requireSuperAdmin(context);
    if (auth.error) return auth.error;
    let body: any;
    try { body = await context.request.json(); } catch { return json({ success: false, message: 'Data tidak valid.' }, 400); }
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : username;
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[A-Za-z0-9_.-]{3,40}$/.test(username) || username.toLowerCase() === 'agusto') {
      return json({ success: false, message: 'Username 3–40 karakter; gunakan huruf, angka, titik, garis bawah, atau strip. Username Agusto khusus Super Admin.' }, 400);
    }
    if (password.length < 12 || password.length > 200) return json({ success: false, message: 'Password harus 12–200 karakter.' }, 400);
    if (!fullName || fullName.length > 100) return json({ success: false, message: 'Nama admin wajib diisi (maksimal 100 karakter).' }, 400);
    const existing = await context.env.DB.prepare('SELECT id FROM admins WHERE lower(username) = lower(?) LIMIT 1').bind(username).first<any>();
    if (existing) return json({ success: false, message: 'Username sudah digunakan.' }, 409);
    const stored = await derivePassword(password);
    await context.env.DB.prepare('INSERT INTO admins (username, password_hash, full_name, is_active) VALUES (?, ?, ?, 1)').bind(username, stored, fullName).run();
    return json({ success: true, message: 'Akun admin baru berhasil dibuat.' });
  } catch (error) {
    console.error('ADMIN ACCOUNTS CREATE ERROR:', error);
    return json({ success: false, message: 'Gagal membuat akun admin.' }, 500);
  }
}

export async function onRequestPatch(context: any) {
  if (!isSameOriginRequest(context.request)) return json({ success: false, message: 'Asal permintaan tidak diizinkan.' }, 403);
  try {
    const auth = await requireSuperAdmin(context);
    if (auth.error) return auth.error;
    let body: any;
    try { body = await context.request.json(); } catch { return json({ success: false, message: 'Data tidak valid.' }, 400); }
    const id = Number(body.admin_id);
    if (!Number.isSafeInteger(id) || id < 1) return json({ success: false, message: 'ID admin tidak valid.' }, 400);
    const target = await context.env.DB.prepare('SELECT id, username FROM admins WHERE id = ? LIMIT 1').bind(id).first<any>();
    if (!target) return json({ success: false, message: 'Admin tidak ditemukan.' }, 404);
    if (target.username === 'Agusto' || id === auth.admin.id) return json({ success: false, message: 'Akun Super Admin tidak dapat dinonaktifkan.' }, 403);
    const active = body.is_active === true ? 1 : body.is_active === false ? 0 : null;
    if (active === null) return json({ success: false, message: 'Status akun tidak valid.' }, 400);
    await context.env.DB.prepare('UPDATE admins SET is_active = ? WHERE id = ?').bind(active, id).run();
    if (active === 0) await context.env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').bind(id).run();
    return json({ success: true, message: active ? 'Admin berhasil diaktifkan.' : 'Admin berhasil dinonaktifkan.' });
  } catch (error) {
    console.error('ADMIN ACCOUNTS UPDATE ERROR:', error);
    return json({ success: false, message: 'Gagal mengubah status admin.' }, 500);
  }
}

export async function onRequestDelete(context: any) {
  if (!isSameOriginRequest(context.request)) return json({ success: false, message: 'Asal permintaan tidak diizinkan.' }, 403);
  try {
    const auth = await requireSuperAdmin(context);
    if (auth.error) return auth.error;
    let body: any;
    try { body = await context.request.json(); } catch { return json({ success: false, message: 'Data tidak valid.' }, 400); }
    const id = Number(body.admin_id);
    if (!Number.isSafeInteger(id) || id < 1) return json({ success: false, message: 'ID admin tidak valid.' }, 400);
    const target = await context.env.DB.prepare('SELECT id, username FROM admins WHERE id = ? LIMIT 1').bind(id).first<any>();
    if (!target) return json({ success: false, message: 'Admin tidak ditemukan.' }, 404);
    if (target.username === 'Agusto' || id === auth.admin.id) return json({ success: false, message: 'Akun Super Admin tidak dapat dihapus.' }, 403);
    await context.env.DB.batch([
      context.env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ?').bind(id),
      context.env.DB.prepare('DELETE FROM admins WHERE id = ?').bind(id),
    ]);
    return json({ success: true, message: 'Akun admin berhasil dihapus.' });
  } catch (error) {
    console.error('ADMIN ACCOUNTS DELETE ERROR:', error);
    return json({ success: false, message: 'Gagal menghapus akun admin.' }, 500);
  }
}
