import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireRole } from "../middlewares/auth";
import { makeRateLimiter } from "../middlewares/rate-limit";
import { logAudit } from "../lib/audit";
import { getOwnerNotificationContact, requestOwnerContactVerification, verifyOwnerContact, revokeOwnerContact } from "../lib/owner-notification-contact";

const router = Router();
const path = "/settings/owner-notification-contact";
const limit = makeRateLimiter({name:"owner-notification-contact",max:30,windowMs:15*60_000});
function sameOrigin(req: Request, res: Response, next: NextFunction) {
  const origin = req.get("origin");
  if (req.get("sec-fetch-site") === "cross-site" ||
     (origin && origin !== `${req.protocol}://${req.get("host")}`)) {
    res.status(403).json({error:"Origin tidak diizinkan."}); return;
  }
  res.set("Cache-Control","no-store");
  next();
}
const ownerId = (req: Request) => String(req.user!.dbId);
function failure(res: Response) {res.status(500).json({error:"Pengaturan notifikasi tidak dapat diproses."});}
router.get(path,requireRole("owner"),sameOrigin,async(req,res)=>{
  try {
    const state=await getOwnerNotificationContact(ownerId(req));
    if(!state) {res.status(403).json({error:"Hanya Owner aktif."});return;}
    res.json(state);
  } catch {failure(res);}
});
router.post(path+"/request",requireRole("owner"),sameOrigin,limit,async(req,res)=>{
  try {
    if(!req.is("application/json")) {res.status(415).json({error:"JSON diperlukan."});return;}
    const parsed=z.object({phone:z.string().min(8).max(25)}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:"Nomor tidak valid."});return;}
    const result=await requestOwnerContactVerification(ownerId(req),parsed.data.phone);
    void logAudit(req,{action:result.ok?"owner_notification_challenge_requested":"owner_notification_challenge_rejected",entityType:"owner_notification_contact",entityId:ownerId(req)});
    if(!result.ok){res.status(result.status).json({error:result.error});return;}
    res.json({ok:true});
  }catch{failure(res);}
});
router.post(path+"/verify",requireRole("owner"),sameOrigin,limit,async(req,res)=>{
  try {
    if(!req.is("application/json")) {res.status(415).json({error:"JSON diperlukan."});return;}
    const parsed=z.object({code:z.string().regex(/^\d{8}$/)}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:"Kode 8 digit diperlukan."});return;}
    const result=await verifyOwnerContact(ownerId(req),parsed.data.code);
    void logAudit(req,{action:result.ok?"owner_notification_contact_verified":"owner_notification_verification_rejected",entityType:"owner_notification_contact",entityId:ownerId(req)});
    if(!result.ok){res.status(result.status).json({error:result.error});return;}
    res.json({ok:true});
  }catch{failure(res);}
});
router.delete(path,requireRole("owner"),sameOrigin,limit,async(req,res)=>{
  try {
    const result=await revokeOwnerContact(ownerId(req));
    if(!result.ok){res.status(result.status).json({error:result.error});return;}
    void logAudit(req,{action:"owner_notification_contact_revoked",entityType:"owner_notification_contact",entityId:ownerId(req)});
    res.json({ok:true});
  }catch{failure(res);}
});
export default router;
