import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card,CardContent,CardHeader,CardTitle,CardDescription } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AlertDialog,AlertDialogAction,AlertDialogCancel,AlertDialogContent,AlertDialogDescription,AlertDialogFooter,AlertDialogHeader,AlertDialogTitle,AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { ShieldCheck } from "lucide-react";

const path="/api/settings/owner-notification-contact";
type State={verifiedPhone:string|null;verifiedAt:string|null;pendingPhone:string|null;expiresAt:string|null;available:boolean};
async function action(suffix:string,method:string,body?:object) {
  const res=await apiFetch(path+suffix,{method,...(body?{headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{})});
  const data=await res.json();
  if(!res.ok)throw new Error(data.error??"Pengaturan tidak dapat diproses.");
  return data;
}
export function OwnerNotificationContactPanel(){
  const {data:user}=useAuth();
  const {toast}=useToast();
  const qc=useQueryClient();
  const [phone,setPhone]=useState("");
  const [code,setCode]=useState("");
  const queryKey=[path,user?.dbId];
  const state=useQuery<State>({queryKey,enabled:user?.role==="owner",retry:false,queryFn:()=>action("","GET")});
  const mutation=useMutation({mutationFn:({suffix,method,body}:{suffix:string;method:string;body?:object})=>action(suffix,method,body),
    onSettled:()=>{void qc.invalidateQueries({queryKey});},
    onSuccess:()=>{setCode("");setPhone("");toast({title:"Pengaturan notifikasi diperbarui"});},
    onError:(err:Error)=>{setCode("");toast({title:"Belum berhasil",description:err.message,variant:"destructive"});}});
  if(user?.role!=="owner")return null;
  const info=state.data;
  const busy=mutation.isPending || state.isLoading || !info;
  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-primary"/>Nomor WA Notifikasi Owner</CardTitle>
      <CardDescription>Kontak khusus peringatan penagihan. Tidak mengubah nomor login.</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      {state.isError&&<p role="alert" className="text-sm text-destructive">Pengaturan belum dapat dimuat. <Button type="button" variant="link" onClick={()=>state.refetch()}>Coba lagi</Button></p>}
      {info&&<div className="flex flex-wrap items-center gap-2"><Badge variant={info.verifiedPhone?"default":"secondary"}>{info.verifiedPhone?"Terverifikasi":"Belum terverifikasi"}</Badge>{info.verifiedPhone&&<span className="text-sm font-medium">+{info.verifiedPhone}</span>}</div>}
      {info&&!info.available&&<p role="status" className="text-sm text-muted-foreground">Transport verifikasi belum tersedia. Tidak ada WA yang dikirim.</p>}
      <form className="space-y-2" onSubmit={e=>{e.preventDefault();mutation.mutate({suffix:"/request",method:"POST",body:{phone}});}}>
        <Label htmlFor="owner-alert-phone">Nomor notifikasi baru</Label>
        <div className="flex flex-col sm:flex-row gap-2">
          <Input id="owner-alert-phone" type="tel" value={phone} onChange={e=>setPhone(e.target.value)} placeholder="08xxxxxxxxxx" autoComplete="off" required maxLength={25} disabled={busy||!info?.available}/>
          <Button type="submit" disabled={busy||!info?.available||!phone.trim()}>Kirim kode verifikasi</Button>
        </div>
      </form>
      {info?.pendingPhone&&<form className="space-y-2" onSubmit={e=>{e.preventDefault();mutation.mutate({suffix:"/verify",method:"POST",body:{code}});}}>
        <Label htmlFor="owner-alert-code">Kode 8 digit dari WA +{info.pendingPhone}</Label>
        <div className="flex flex-col sm:flex-row gap-2">
          <Input id="owner-alert-code" inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,""))} required disabled={busy||!info.available}/>
          <Button type="submit" disabled={busy||!info.available||code.length!==8}>Verifikasi nomor</Button>
        </div>
        <p className="text-xs text-muted-foreground">Kode berlaku lima menit. Nomor lama tetap aktif sampai nomor baru terverifikasi.</p>
      </form>}
      {(info?.verifiedPhone||info?.pendingPhone)&&<AlertDialog><AlertDialogTrigger asChild><Button type="button" variant="outline" disabled={busy}>Hapus kontak notifikasi</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Hapus kontak notifikasi?</AlertDialogTitle><AlertDialogDescription>Nomor tidak lagi menerima peringatan penagihan. Login tetap tidak berubah.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Batal</AlertDialogCancel><AlertDialogAction onClick={()=>mutation.mutate({suffix:"",method:"DELETE"})}>Hapus</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>}
    </CardContent>
  </Card>;
}
