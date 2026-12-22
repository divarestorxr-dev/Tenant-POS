# Tenant POS DEV working guidance

Read the [CST Global Development SOP](https://github.com/Travelintrips/Core-AI-Foundation/blob/ba367396384838cf99d226d2b68236f690011170/CST-GLOBAL-DEVELOPMENT-SOP.md) before classifying a job. Record the SOP version and source commit alongside the Tenant POS commit and evidence.

Use authorized DEV sessions and scoped test tenants. Verify reminders and manual sends through existing flows. Use authorized test destinations and verify that retries do not duplicate outbound messages. Use fixtures for payments and accounting effects.

Use the existing Release Gate and DEV regression workflow where applicable. Record runtime evidence separately from CI. Production changes require explicit owner approval.

## CST READ FIRST dan LOCAL FIRST — SOP kanonis

READ FIRST harus mendahului LOCAL FIRST. Pada awal sesi/tugas, resume/handoff, perubahan model/agent, base/policy/scope/checkpoint/lease, sebelum coding, setelah CI gagal, dan sebelum merge/deploy/Final ACK, baca atau validasi ulang SOP kanonis aktif pada commit resmi, AGENTS.md yang berlaku pada path pekerjaan, runbook/arsitektur, Issue/PR/commit dan keputusan Owner relevan, serta checkpoint dan evidence PASS sebelumnya. Jangan hanya mengandalkan ingatan sesi. Catat bukti pembacaan pada `SOP_READ` existing; pembacaan tidak memberi otorisasi baru. Jika sumber wajib tidak tersedia atau scope/lease/referensi tidak cocok, laporkan `BLOCKED_PRE_CODING` dan lanjut hanya audit read-only yang berizin. Jangan membuat bukti palsu atau mengulang PASS yang masih sah.

Keputusan Owner 22 Desember 2026: adopsi dokumentasi READ FIRST dan LOCAL FIRST berlaku untuk DEV dan tidak menunggu Final ACK binding runtime. Gunakan SOP v1.2.2 pada commit kanonis immutable `ba367396384838cf99d226d2b68236f690011170` (blob `9cff9dc9aabb9328815904d76ec87371412d537b`); catat versi, commit dan bukti pembacaan `SOP_READ` di catatan/checkpoint AI Task yang berizin. Catatan manual yang jujur adalah bukti prosedural, bukan grant atau receipt runtime. Binding identitas, lease/fence dan receipt independen tetap wajib pada eksekusi otomatis yang memerlukannya. CI/review wajib dan gate project tetap berlaku. Jangan memicu deployment yang berkonflik dengan recovery B001-06; worker/dispatcher global tetap OFF, PROD dan database aktif tidak diubah.

## CST LOCAL FIRST — SOP v1.2.2

For each new or resumed DEV job, read the active [canonical CST Global Development SOP](https://github.com/Travelintrips/Core-AI-Foundation/blob/ba367396384838cf99d226d2b68236f690011170/CST-GLOBAL-DEVELOPMENT-SOP.md) at its approved exact commit and this repository's guidance and relevant runbooks before coding or dispatch. Record `SOP_READ` in the job checkpoint: agent identity, time, job ID, repository, SOP version/commit, project guidance path/blob or commit, base SHA, environment, authorized scope and checkpoint reference. Team Leader checks the receipt on handoff. If references or scope cannot be verified, continue only safe read-only audit; never treat the receipt as authority.

Use LOCAL FIRST: verify the local worktree/base SHA and lockfile, audit the entire affected path, fix related root causes together, and run relevant synthetic/isolated DEV tests before requesting ready-for-review PR. Record commands/results and valid prior PASS evidence; repeat only affected or mandatory checks. Do not debug on PROD or an active operational database. CI and required exact-SHA approvals, security, RLS, OTP, lease/fencing and release gates remain mandatory. No global worker/dispatcher activation or PROD change is granted by this guide. Documentation alone is not runtime enforcement.
