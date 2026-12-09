'use strict';

/**
 * Wraps Moodle Web Services REST API calls.
 * All public functions return a result object; they NEVER throw.
 *
 * Required env vars:
 *   MOODLE_URL       e.g. https://moodle.example.com
 *   MOODLE_TOKEN     Web Services token (generated in Moodle admin)
 *   MOODLE_MOCK      'true' to skip real calls (local dev)
 *   MOODLE_ROLE_ID   Moodle role ID for enrollment (default: 5 = student)
 */

const https = require('https');
const http  = require('http');
const { URL, URLSearchParams } = require('url');
const crypto = require('crypto');

const MOODLE_URL     = (process.env.MOODLE_URL || '').replace(/\/$/, '');
const MOODLE_TOKEN   = process.env.MOODLE_TOKEN  || '';
const MOODLE_MOCK    = process.env.MOODLE_MOCK   === 'true';
const MOODLE_ROLE_ID = parseInt(process.env.MOODLE_ROLE_ID || '5', 10);

// ─── Internal HTTP helper ────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function moodleRequestOnce(wsfunction, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!MOODLE_URL) {
      return reject(new Error('MOODLE_URL no configurado'));
    }

    const base = new URL('/webservice/rest/server.php', MOODLE_URL);
    const body = new URLSearchParams({
      wstoken:            MOODLE_TOKEN,
      moodlewsrestformat: 'json',
      wsfunction,
      ...params
    }).toString();

    const isHttps = base.protocol === 'https:';
    const options = {
      hostname: base.hostname,
      port:     base.port || (isHttps ? 443 : 80),
      path:     base.pathname,
      method:   'POST',
      headers: {
        'Content-Type':   'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    };

    const transport = isHttps ? https : http;
    const req = transport.request(options, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Moodle HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.exception) {
            return reject(new Error(`[${parsed.errorcode}] ${parsed.message}`));
          }
          resolve(parsed);
        } catch {
          reject(new Error(`Moodle respuesta no-JSON: ${raw.slice(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Moodle request timeout (${timeoutMs / 1000}s)`)));
    req.write(body);
    req.end();
  });
}

// Reintenta una vez, solo si el fallo fue por timeout (no tiene sentido reintentar
// un error de validación o de permisos: va a fallar igual e instantáneo). El Moodle
// del cliente ocasionalmente tarda más de lo esperado en responder (confirmado en
// logs de PD: 3 activaciones fallidas por timeout en create_user/enroll en una
// semana) — un segundo intento con más margen absorbe esa lentitud puntual en vez
// de perder la activación del voucher.
const MOODLE_TIMEOUT_MS = 15000;
const MOODLE_RETRY_TIMEOUT_MS = 20000;
const MOODLE_RETRY_DELAY_MS = 800;

async function moodleRequest(wsfunction, params) {
  try {
    return await moodleRequestOnce(wsfunction, params, MOODLE_TIMEOUT_MS);
  } catch (err) {
    if (!/timeout/i.test(err.message)) throw err;
    await sleep(MOODLE_RETRY_DELAY_MS);
    return moodleRequestOnce(wsfunction, params, MOODLE_RETRY_TIMEOUT_MS);
  }
}

// ─── Mock responses ──────────────────────────────────────────────────────────

let _mockIdCounter = 5000;

function mockEnrollStudent(email, moodleCourseId, timeend) {
  const id = ++_mockIdCounter;
  const endLabel = timeend && Number(timeend) > 0 ? new Date(Number(timeend) * 1000).toISOString().slice(0, 10) : 'ilimitado';
  // Credenciales simuladas para poder probar el correo de bienvenida end-to-end en local
  const username = email.toLowerCase().replace('@', '.').replace(/[^a-z0-9._-]/g, '_');
  const tempPassword = `Mock-${id}-Aa!`;
  console.log(`[MOODLE MOCK] enrollStudent email=${email} courseId=${moodleCourseId} timeend=${endLabel} → userId=${id}`);
  return { mocked: true, moodleUserId: id, createdNewUser: true, moodleUsername: username, moodleTempPassword: tempPassword };
}

function mockGetCourseCompletionStatus(moodleUserId, moodleCourseId) {
  // Course IDs 800-899 simulan cursos completados automáticamente
  const autoComplete = moodleCourseId >= 800 && moodleCourseId <= 899;
  console.log(`[MOODLE MOCK] getCourseCompletionStatus userId=${moodleUserId} courseId=${moodleCourseId} → completed=${autoComplete}`);
  return {
    completed:     autoComplete,
    timecompleted: autoComplete ? Math.floor(Date.now() / 1000) : 0,
    statustext:    autoComplete ? 'Complete' : 'In progress'
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Find Moodle user by email.
 * Returns { moodleUserId } or { moodleUserId: null } if not found, or { error }.
 */
async function findUserByEmail(email) {
  try {
    const users = await moodleRequest('core_user_get_users_by_field', {
      field:       'email',
      'values[0]': email
    });
    if (!Array.isArray(users) || users.length === 0) {
      return { moodleUserId: null };
    }
    return { moodleUserId: users[0].id };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Create a Moodle user. Username is derived from email.
 * Returns { moodleUserId } or { error }.
 */
async function createUser(email, firstName, lastName) {
  const username = email
    .toLowerCase()
    .replace('@', '.')
    .replace(/[^a-z0-9._-]/g, '_');

  const password = generateMoodlePassword();
  try {
    const result = await moodleRequest('core_user_create_users', {
      'users[0][username]':  username,
      'users[0][email]':     email,
      'users[0][firstname]': firstName || email.split('@')[0],
      'users[0][lastname]':  lastName  || 'Student',
      'users[0][password]':  password,
      'users[0][auth]':      'manual'
    });
    if (!Array.isArray(result) || result.length === 0) {
      return { error: 'Moodle createUser retornó resultado vacío' };
    }
    return { moodleUserId: result[0].id, moodleUsername: username, moodleTempPassword: password };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Force a user to change their password on next login.
 * Non-fatal: logs but does not block enrollment on failure.
 */
async function forcePasswordChange(moodleUserId) {
  try {
    await moodleRequest('core_user_update_users', {
      'users[0][id]':                  moodleUserId,
      'users[0][forcepasswordchange]': '1'
    });
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Set a Moodle user's real password — usado por el flujo de "crea tu contraseña"
 * del correo de bienvenida (QA-08): en vez de mandar por correo la contraseña
 * temporal generada en createUser(), el estudiante elige la suya a través de un
 * enlace de un solo uso, y acá se la aplicamos a su cuenta real de Moodle.
 * Reusa core_user_update_users, ya whitelisteado para forcePasswordChange.
 */
async function setUserPassword(moodleUserId, newPassword) {
  if (MOODLE_MOCK) {
    console.log(`[MOODLE MOCK] setUserPassword userId=${moodleUserId}`);
    return { ok: true, mocked: true };
  }
  try {
    await moodleRequest('core_user_update_users', {
      'users[0][id]':       moodleUserId,
      'users[0][password]': newPassword
    });
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Enroll a Moodle user in a course.
 * @param {number} timeend - Unix timestamp (seconds) en que expira la matrícula. 0/null = ilimitado.
 * Returns { ok: true } or { error }.
 */
async function enrollUserInCourse(moodleUserId, moodleCourseId, timeend) {
  try {
    const params = {
      'enrolments[0][roleid]':   MOODLE_ROLE_ID,
      'enrolments[0][userid]':   moodleUserId,
      'enrolments[0][courseid]': moodleCourseId
    };
    if (timeend && Number(timeend) > 0) {
      params['enrolments[0][timestart]'] = Math.floor(Date.now() / 1000);
      params['enrolments[0][timeend]']   = Math.floor(Number(timeend));
    }
    await moodleRequest('enrol_manual_enrol_users', params);
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Find a course group by name (case-insensitive) or create it.
 * Returns { groupId } or { error }.
 */
async function findOrCreateGroup(courseId, groupName) {
  try {
    const existing = await moodleRequest('core_group_get_course_groups', { courseid: courseId });
    if (!Array.isArray(existing)) return { error: 'Respuesta inesperada de Moodle (get_course_groups)' };
    const needle = groupName.trim().toLowerCase();
    const match = existing.find(g => (g.name || '').trim().toLowerCase() === needle);
    if (match) return { groupId: match.id };

    const created = await moodleRequest('core_group_create_groups', {
      'groups[0][courseid]':          courseId,
      'groups[0][name]':              groupName,
      // description/descriptionformat son VALUE_REQUIRED en esta versión de
      // Moodle aunque conceptualmente sean opcionales — sin ellos tira
      // invalid_parameter_exception (confirmado en local).
      'groups[0][description]':       '',
      'groups[0][descriptionformat]': 1
    });
    if (!Array.isArray(created) || created.length === 0) {
      return { error: 'Moodle create_groups retornó resultado vacío' };
    }
    return { groupId: created[0].id };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Add a user to a group. Idempotent from our side (Moodle ignores duplicates).
 * Returns { ok: true } or { error }.
 */
async function addUserToGroup(groupId, moodleUserId) {
  try {
    await moodleRequest('core_group_add_group_members', {
      'members[0][groupid]': groupId,
      'members[0][userid]':  moodleUserId
    });
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * find-or-create + add member, wrapped so a failure here never blocks a
 * successful course enrollment. Sin `groupName` → SKIPPED.
 */
async function assignToGroup(moodleCourseId, moodleUserId, groupName) {
  if (!groupName) return { groupStatus: 'SKIPPED' };
  if (MOODLE_MOCK) return { groupStatus: 'MOCKED' };

  const groupResult = await findOrCreateGroup(moodleCourseId, groupName);
  if (groupResult.error) {
    return { groupStatus: 'FAILED', groupError: `find_or_create_group: ${groupResult.error}` };
  }

  const memberResult = await addUserToGroup(groupResult.groupId, moodleUserId);
  if (memberResult.error) {
    return { groupStatus: 'FAILED', groupError: `add_group_member: ${memberResult.error}`, moodleGroupId: groupResult.groupId };
  }

  return { groupStatus: 'OK', moodleGroupId: groupResult.groupId };
}

/**
 * High-level: find-or-create user then enroll in course, then (optionally)
 * assign to a Moodle group by name — replica el grupo=partner del CSV
 * bulk-upload manual que usaban antes de la app. Ver [[grupo-moodle-partner]].
 *
 * Returns one of:
 *   { enrolled: true, moodleUserId, groupStatus, moodleGroupId?, groupError? }  — éxito real
 *   { mocked: true, moodleUserId, groupStatus }                                 — modo mock
 *   { skipped: true, reason }                                                   — sin moodle_course_id
 *   { error, moodleUserId? }                                                    — fallo parcial o total
 *
 * El grupo NUNCA bloquea el resultado: si falla, `groupStatus: 'FAILED'` pero
 * `enrolled`/`mocked` siguen en true (la matrícula al curso ya es lo importante).
 */
async function enrollStudent({ email, firstName, lastName, moodleCourseId, expiresAt, groupName }) {
  if (!moodleCourseId) {
    return { skipped: true, reason: 'no_moodle_course_id' };
  }

  // Convierte expiresAt (Date | ISO string | timestamp) a Unix segundos para Moodle
  const timeend = expiresAt ? Math.floor(new Date(expiresAt).getTime() / 1000) : 0;

  if (MOODLE_MOCK) {
    const mocked = mockEnrollStudent(email, moodleCourseId, timeend);
    const groupResult = await assignToGroup(moodleCourseId, mocked.moodleUserId, groupName);
    return { ...mocked, ...groupResult };
  }

  // Step 1: find existing user
  const findResult = await findUserByEmail(email);
  if (findResult.error) {
    return { error: `find_user: ${findResult.error}` };
  }

  let moodleUserId = findResult.moodleUserId;

  // Step 2: create if not found
  let moodleUsername = null;
  let moodleTempPassword = null;
  let createdNewUser = false;
  if (!moodleUserId) {
    const createResult = await createUser(email, firstName, lastName);
    if (createResult.error) {
      return { error: `create_user: ${createResult.error}` };
    }
    moodleUserId = createResult.moodleUserId;
    moodleUsername = createResult.moodleUsername;
    moodleTempPassword = createResult.moodleTempPassword;
    createdNewUser = true;

    // Force password change on first login (non-fatal if unsupported)
    const fpcResult = await forcePasswordChange(moodleUserId);
    if (fpcResult.error) {
      console.warn(`[MOODLE] forcePasswordChange failed (non-fatal): ${fpcResult.error}`);
    }
  }

  // Step 3: enroll (con fecha de expiración si aplica)
  const enrollResult = await enrollUserInCourse(moodleUserId, moodleCourseId, timeend);
  if (enrollResult.error) {
    return { error: `enroll: ${enrollResult.error}`, moodleUserId };
  }

  // Step 4: grupo=partner (no bloqueante, ver assignToGroup)
  const groupResult = await assignToGroup(moodleCourseId, moodleUserId, groupName);

  return { enrolled: true, moodleUserId, moodleUsername, moodleTempPassword, createdNewUser, ...groupResult };
}

/**
 * Check if a Moodle user has completed a course.
 *
 * Uses Moodle WS: core_completion_get_course_completion_status
 *   { completionstatus: { id, statustext, timecompleted, ... } }
 *
 * Returns one of:
 *   { completed: true,  timecompleted, statustext }  — completado
 *   { completed: false, timecompleted: 0 }            — en progreso
 *   { error }                                          — fallo de llamada
 */
async function getCourseCompletionStatus(moodleUserId, moodleCourseId) {
  if (!moodleUserId || !moodleCourseId) {
    return { error: 'moodleUserId y moodleCourseId son requeridos' };
  }

  if (MOODLE_MOCK) {
    return mockGetCourseCompletionStatus(moodleUserId, moodleCourseId);
  }

  try {
    const result = await moodleRequest('core_completion_get_course_completion_status', {
      courseid: moodleCourseId,
      userid:   moodleUserId
    });
    const cs = result && result.completionstatus;
    if (!cs) return { completed: false, timecompleted: 0, statustext: '' };
    const completed = Boolean(cs.timecompleted && cs.timecompleted > 0);
    return {
      completed,
      timecompleted: cs.timecompleted || 0,
      statustext:    cs.statustext    || ''
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─── Utility ─────────────────────────────────────────────────────────────────

function generateMoodlePassword() {
  const base = crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, 'X');
  return `M!${base}1a`;
}

/**
 * Fetch all courses from Moodle.
 * Returns { courses: [{ id, shortname, fullname, summary, visible, lang }] } or { error }.
 * Uses Moodle WS: core_course_get_courses (empty options = all courses, skips site course id=1)
 */
// Moodle entrega los nombres con entidades HTML (&amp;, &quot;...): se decodifican para guardarlos limpios.
function decodeEntities(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

async function getCourses() {
  if (MOODLE_MOCK) {
    return {
      courses: [
        { id: 2, shortname: 'JAVA-01', fullname: 'Certificación Java Developer', summary: 'Curso de Java', visible: 1, lang: 'es' },
        { id: 3, shortname: 'AWS-01',  fullname: 'Certificación AWS Solutions Architect', summary: '', visible: 1, lang: 'es' },
        { id: 4, shortname: 'PMP-01',  fullname: 'Certificación PMP Project Management', summary: '', visible: 1, lang: 'es' }
      ]
    };
  }

  try {
    const result = await moodleRequest('core_course_get_courses', {});
    if (!Array.isArray(result)) return { error: 'Respuesta inesperada de Moodle' };
    // Filter out the site course (id=1)
    const courses = result
      .filter(c => c.id !== 1)
      .map(c => ({
        id:        c.id,
        shortname: decodeEntities(c.shortname),
        fullname:  decodeEntities(c.fullname),
        summary:   c.summary ? c.summary.replace(/<[^>]*>/g, '').trim() : '',
        visible:   c.visible,
        // Idioma del curso ('es'/'en'/...) — algunas certificaciones existen
        // duplicadas por idioma (mismo nombre, `lang` distinto); ver `courses.lang`.
        lang:      c.lang || null,
        // Categoría de Moodle: el cliente marca como "Old" (id configurable) los cursos en desuso.
        categoryid: c.categoryid != null ? c.categoryid : null
      }));
    return { courses };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Test Moodle connection by calling core_course_get_courses.
 * Uses the same function as the sync — if it works, the token is valid.
 * Returns { ok: true, sitename, course_count } or { error }.
 */
async function testConnection() {
  if (MOODLE_MOCK) {
    return { ok: true, sitename: 'Moodle Mock (modo prueba)', username: 'mock_user' };
  }
  try {
    const result = await moodleRequest('core_course_get_courses', {});
    if (!Array.isArray(result)) return { error: 'Respuesta inesperada de Moodle' };
    const visible = result.filter(c => c.id !== 1);
    return { ok: true, sitename: MOODLE_URL, username: 'token_válido', course_count: visible.length };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Get quizzes in a course.
 * Returns { quizzes: [{ id, coursemodule, name, gradepass }] } or { error }.
 */
async function getCourseQuizzes(moodleCourseId) {
  if (MOODLE_MOCK) {
    return { quizzes: [] };
  }
  try {
    const result = await moodleRequest('mod_quiz_get_quizzes_by_courses', {
      'courseids[0]': moodleCourseId
    });
    const quizzes = (result && result.quizzes) || (Array.isArray(result) ? result : []);
    return {
      quizzes: quizzes.map(q => ({
        id:           q.id,
        coursemodule: q.coursemodule,
        name:         q.name,
        gradepass:    parseFloat(q.gradepass || 0)
      }))
    };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Get the best quiz grade for a user.
 * Returns { hasgrade, grade, passed } or { error }.
 * gradepass is the minimum passing grade (0-100 scale).
 */
async function getUserQuizBestGrade(moodleUserId, quizCourseModuleId, gradepass = 60) {
  if (MOODLE_MOCK) {
    return { hasgrade: false, grade: 0, passed: false };
  }
  try {
    const result = await moodleRequest('mod_quiz_get_user_best_grade', {
      quizid: quizCourseModuleId,
      userid: moodleUserId
    });
    const hasgrade = Boolean(result && result.hasgrade);
    const grade    = hasgrade ? parseFloat(result.grade || 0) : 0;
    const maxgrade = hasgrade ? parseFloat(result.grademax || 100) : 100;
    const pct      = maxgrade > 0 ? (grade / maxgrade) * 100 : 0;
    return { hasgrade, grade: pct, passed: hasgrade && pct >= gradepass };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * Get activity completion status for a user in a course.
 * Returns { activities: [{ cmid, modname, state }] } or { error }.
 * state: 0=incomplete, 1=complete, 2=complete-pass, 3=complete-fail
 */
async function getActivitiesCompletion(moodleUserId, moodleCourseId) {
  if (MOODLE_MOCK) {
    return { activities: [] };
  }
  try {
    const result = await moodleRequest('core_completion_get_activities_completion_status', {
      courseid: moodleCourseId,
      userid:   moodleUserId
    });
    const statuses = (result && result.statuses) || [];
    return {
      activities: statuses.map(s => ({
        cmid:    s.cmid,
        modname: s.modname,
        state:   s.state  // 0=incomplete, 1=complete, 2=complete-pass, 3=complete-fail
      }))
    };
  } catch (err) {
    return { error: err.message };
  }
}

function isMockMode() {
  return MOODLE_MOCK;
}

// Reporte de un grupo de Moodle (= partner): en qué cursos existe y quién está en él.
// Solo lecturas del WS. Caché en memoria 5 min por grupo + cursos.
const groupReportCache = new Map();
const GROUP_REPORT_TTL_MS = 5 * 60 * 1000;

// Normaliza un nombre de grupo para comparar: quita acentos, baja a minúsculas,
// colapsa espacios y cambia cualquier puntuación (guiones, puntos, etc.) por espacio.
// Sigue siendo una igualdad exacta (no un LIKE difuso) — solo tolera que el nombre
// guardado en `partners.group_name` y el real en Moodle difieran en formato
// (ENTREAGILES / Entre Agiles / Entre-Ágiles), sin arriesgarse a cruzar dos partners
// distintos cuyo nombre comparta solo una porción del texto.
function normalizeGroupName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function mapWithLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function getGroupReport(groupName, moodleCourseIds, { refresh = false } = {}) {
  const needle = normalizeGroupName(groupName);
  const ids = [...new Set((moodleCourseIds || []).map(Number))].filter(Boolean).sort((a, b) => a - b);
  if (!needle) return { error: 'groupName requerido' };
  const key = needle + '|' + ids.join(',');
  const hit = groupReportCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < GROUP_REPORT_TTL_MS) return hit.data;

  try {
    const allCourses = await moodleRequest('core_course_get_courses', {});
    const byId = new Map((Array.isArray(allCourses) ? allCourses : []).map(c => [c.id, c]));

    const found = await mapWithLimit(ids, 8, async (cid) => {
      const groups = await moodleRequest('core_group_get_course_groups', { courseid: String(cid) });
      if (!Array.isArray(groups)) return null;
      const g = groups.find(x => normalizeGroupName(x.name) === needle);
      if (!g) return null;
      const mem = await moodleRequest('core_group_get_group_members', { 'groupids[0]': String(g.id) });
      const userIds = Array.isArray(mem) && mem[0] && Array.isArray(mem[0].userids) ? mem[0].userids : [];
      const c = byId.get(cid) || {};

      // Fecha de matriculación por usuario en este curso, vía el plugin local_certjoin.
      // Si el plugin no tiene esta función (instalación vieja, no reinstalada aún) o falla,
      // degrada con gracia: el reporte sigue funcionando sin esa columna.
      let enrolledAt = new Map();
      let enrolEnd = new Map();
      if (userIds.length) {
        try {
          const enrolParams = { courseid: String(cid) };
          userIds.forEach((id, j) => { enrolParams['userids[' + j + ']'] = String(id); });
          const enrolments = await moodleRequest('local_certjoin_get_enrolment_dates', enrolParams);
          if (Array.isArray(enrolments)) {
            enrolments.forEach(e => { enrolledAt.set(e.userid, e.timecreated); if (e.timeend !== undefined) enrolEnd.set(e.userid, e.timeend); });
          }
        } catch (e) { /* plugin no instalado/actualizado: sin fecha de matrícula */ }
      }

      return {
        moodle_course_id: cid,
        course_name: c.fullname || null,
        visible: c.visible === undefined ? null : c.visible === 1,
        enddate: c.enddate || 0,
        moodle_group_id: g.id,
        user_ids: userIds,
        enrolled_at: enrolledAt,
        enrol_end: enrolEnd,
      };
    });
    const rows = found.filter(Boolean);

    // Datos de los estudiantes, en lotes de 50
    const allUserIds = [...new Set(rows.flatMap(r => r.user_ids))];
    const userMap = new Map();
    for (let i = 0; i < allUserIds.length; i += 50) {
      const params = { field: 'id' };
      allUserIds.slice(i, i + 50).forEach((id, j) => { params['values[' + j + ']'] = String(id); });
      const users = await moodleRequest('core_user_get_users_by_field', params);
      if (Array.isArray(users)) {
        users.forEach(u => userMap.set(u.id, { id: u.id, username: u.username, fullname: u.fullname, email: u.email || null }));
      }
    }

    const data = {
      group_name: groupName,
      courses: rows.map(r => ({
        moodle_course_id: r.moodle_course_id,
        course_name: r.course_name,
        visible: r.visible,
        enddate: r.enddate,
        moodle_group_id: r.moodle_group_id,
        members: r.user_ids.map(id => userMap.get(id))
          .filter(Boolean)
          .map(u => ({ ...u, enrolled_at: r.enrolled_at.has(u.id) ? r.enrolled_at.get(u.id) : null, enrol_end: r.enrol_end.has(u.id) ? r.enrol_end.get(u.id) : null })),
      })),
    };
    groupReportCache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    return { error: e.message };
  }
}

// Certificados (customcert) emitidos en los cursos indicados, vía el plugin
// local_certjoin instalado en Moodle (local_certjoin_get_certificate_issues).
// Devuelve [] si el plugin no está instalado o si falla, nunca lanza.
const certIssuesCache = new Map();
const CERT_ISSUES_TTL_MS = 5 * 60 * 1000;

async function getCertificateIssues(moodleCourseIds, { refresh = false } = {}) {
  const ids = [...new Set((moodleCourseIds || []).map(Number))].filter(Boolean).sort((a, b) => a - b);
  if (!ids.length) return [];
  const key = ids.join(',');
  const hit = certIssuesCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < CERT_ISSUES_TTL_MS) return hit.data;

  try {
    const params = {};
    ids.forEach((id, i) => { params['courseids[' + i + ']'] = String(id); });
    const r = await moodleRequest('local_certjoin_get_certificate_issues', params);
    const data = Array.isArray(r) ? r : [];
    certIssuesCache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    return [];
  }
}

module.exports = {
  enrollStudent,
  findUserByEmail,
  createUser,
  enrollUserInCourse,
  getCourseCompletionStatus,
  getCourseQuizzes,
  getUserQuizBestGrade,
  getActivitiesCompletion,
  getCourses,
  testConnection,
  getGroupReport,
  getCertificateIssues,
  setUserPassword,
  isMockMode
};
