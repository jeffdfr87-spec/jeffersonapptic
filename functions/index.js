import { randomBytes, createHash } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";

const REGION = "southamerica-west1";
const ROOT_EMAIL = "jefferson@jeffersonapptic.com";
const USER_DOMAIN = "@favimaravance.com";
const app = initializeApp();
const auth = getAuth(app);
const db = getFirestore(app, "fabimaravance");

function genericRecoveryResponse() {
  return { message: "Si el correo corresponde a una cuenta activa, la solicitud quedó pendiente de revisión." };
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

async function consumeLimit(key, maxAttempts, windowMs) {
  const ref = db.collection("passwordResetRateLimits").doc(digest(key));
  const now = Date.now();
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.exists ? snapshot.data() : {};
    const startedAt = data.windowStartedAt?.toMillis?.() || 0;
    const activeWindow = startedAt > 0 && now - startedAt < windowMs;
    const attempts = activeWindow ? Number(data.attempts || 0) + 1 : 1;
    if (attempts > maxAttempts) return false;
    transaction.set(ref, {
      attempts,
      windowStartedAt: activeWindow ? data.windowStartedAt : Timestamp.fromMillis(now),
      updatedAt: FieldValue.serverTimestamp()
    });
    return true;
  });
}

function requireRoot(request) {
  const email = String(request.auth?.token?.email || "").toLowerCase();
  if (!request.auth || email !== ROOT_EMAIL || request.auth.token.email_verified !== true) {
    throw new HttpsError("permission-denied", "Solo la cuenta principal puede realizar esta acción.");
  }
}

function createTemporaryPassword() {
  return `Fa!${randomBytes(18).toString("base64url")}7`;
}

export const requestPasswordRecovery = onCall({ region: REGION, maxInstances: 4 }, async (request) => {
  const email = String(request.data?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@favimaravance\.com$/.test(email)) {
    throw new HttpsError("invalid-argument", "Correo no válido.");
  }

  const rawIp = request.rawRequest?.ip || "unknown";
  const allowedEmail = await consumeLimit(`email:${email}`, 3, 60 * 60 * 1000);
  const allowedIp = await consumeLimit(`ip:${rawIp}`, 12, 60 * 60 * 1000);
  if (!allowedEmail || !allowedIp) return genericRecoveryResponse();

  let account;
  try {
    account = await auth.getUserByEmail(email);
  } catch (error) {
    if (error?.code === "auth/user-not-found") return genericRecoveryResponse();
    throw new HttpsError("internal", "No se pudo enviar la solicitud.");
  }

  const accessRef = db.collection("userAccess").doc(account.uid);
  const accessSnapshot = await accessRef.get();
  if (!accessSnapshot.exists || accessSnapshot.data()?.status !== "approved") return genericRecoveryResponse();

  await db.collection("passwordResetRequests").add({
    uid: account.uid,
    email,
    name: account.displayName || email.split("@")[0],
    status: "pending",
    requestedAt: FieldValue.serverTimestamp()
  });
  return genericRecoveryResponse();
});

export const adminIssueTemporaryPassword = onCall({ region: REGION, maxInstances: 4 }, async (request) => {
  requireRoot(request);
  const requestId = String(request.data?.requestId || "");
  if (!requestId || requestId.length > 150) throw new HttpsError("invalid-argument", "Solicitud no válida.");

  const requestRef = db.collection("passwordResetRequests").doc(requestId);
  const requestSnapshot = await requestRef.get();
  if (!requestSnapshot.exists || requestSnapshot.data()?.status !== "pending") {
    throw new HttpsError("failed-precondition", "La solicitud ya fue atendida.");
  }
  const resetRequest = requestSnapshot.data();
  const accessRef = db.collection("userAccess").doc(String(resetRequest.uid || ""));
  const accessSnapshot = await accessRef.get();
  if (!accessSnapshot.exists || accessSnapshot.data()?.status !== "approved" || accessSnapshot.data()?.email !== resetRequest.email) {
    throw new HttpsError("failed-precondition", "La cuenta no está aprobada para ingresar.");
  }

  const temporaryPassword = createTemporaryPassword();
  const now = FieldValue.serverTimestamp();
  await accessRef.update({
    mustChangePassword: true,
    reviewedAt: now,
    reviewedBy: request.auth.uid,
    updatedAt: now
  });

  try {
    await auth.updateUser(resetRequest.uid, { password: temporaryPassword });
    await requestRef.update({
      status: "issued",
      reviewedBy: request.auth.uid,
      reviewedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
  } catch (error) {
    // Keep the account blocked from app data if password replacement failed.
    console.error("No se pudo completar la recuperación de la cuenta", error?.code || "unknown");
    throw new HttpsError("internal", "No se pudo completar el restablecimiento.");
  }

  return { temporaryPassword };
});

export const adminReviewPasswordReset = onCall({ region: REGION, maxInstances: 4 }, async (request) => {
  requireRoot(request);
  const requestId = String(request.data?.requestId || "");
  if (!requestId || requestId.length > 150) throw new HttpsError("invalid-argument", "Solicitud no válida.");
  const requestRef = db.collection("passwordResetRequests").doc(requestId);
  const requestSnapshot = await requestRef.get();
  if (!requestSnapshot.exists || requestSnapshot.data()?.status !== "pending") {
    throw new HttpsError("failed-precondition", "La solicitud ya fue atendida.");
  }
  await requestRef.update({
    status: "rejected",
    reviewedBy: request.auth.uid,
    reviewedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
  return { ok: true };
});

export const completeTemporaryPasswordChange = onCall({ region: REGION, maxInstances: 4 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Inicia sesión para continuar.");
  const newPassword = String(request.data?.newPassword || "");
  if (newPassword.length < 8 || newPassword.length > 128) {
    throw new HttpsError("invalid-argument", "La contraseña debe tener entre 8 y 128 caracteres.");
  }

  const accessRef = db.collection("userAccess").doc(request.auth.uid);
  const accessSnapshot = await accessRef.get();
  const access = accessSnapshot.data();
  if (!accessSnapshot.exists || access?.status !== "approved" || access?.mustChangePassword !== true) {
    throw new HttpsError("failed-precondition", "No hay un cambio de contraseña pendiente.");
  }

  await auth.updateUser(request.auth.uid, { password: newPassword });
  await accessRef.update({ mustChangePassword: false, updatedAt: FieldValue.serverTimestamp() });
  return { ok: true };
});

export const adminDeleteUser = onCall({ region: REGION, maxInstances: 4 }, async (request) => {
  requireRoot(request);
  const uid = String(request.data?.uid || "");
  if (!uid || uid === request.auth.uid || uid.length > 128) {
    throw new HttpsError("invalid-argument", "No puedes dar de baja esta cuenta.");
  }
  const target = await auth.getUser(uid);
  if (String(target.email || "").toLowerCase() === ROOT_EMAIL) {
    throw new HttpsError("permission-denied", "La cuenta principal no se puede dar de baja.");
  }
  const accessRef = db.collection("userAccess").doc(uid);
  const accessSnapshot = await accessRef.get();
  if (!accessSnapshot.exists) throw new HttpsError("not-found", "No se encontró la cuenta.");
  const now = FieldValue.serverTimestamp();
  await accessRef.update({
    status: "deleted",
    reviewedAt: now,
    reviewedBy: request.auth.uid,
    updatedAt: now
  });
  await auth.deleteUser(uid);
  return { ok: true, retainedData: true };
});

