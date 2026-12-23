import { pool } from "@workspace/db";

// These two integration suites mutate the global verified-Owner destination
// set. Vitest may execute files in parallel even with singleFork configured.
// A test-only session lock protects fixture lifetime across separate processes;
// each suite removes its own fixture before releasing it. Application locks
// and production behavior are unchanged.
export async function lockOwnerContactFixtures(): Promise<()=>Promise<void>> {
  const conn=await pool.connect();
  try { await conn.query("SELECT pg_advisory_lock(20261223,97001)"); }
  catch(e) {conn.release();throw e;}
  return async()=>{
    try {await conn.query("SELECT pg_advisory_unlock(20261223,97001)");}
    finally {conn.release();}
  };
}
