import { SyncOperation, SyncState } from '../types';
import { erpLocalDB, ERPStorageState, getDeletedRecordIds, deduplicateStudents, deduplicateUsers } from './indexedDB';
import { isSupabaseConfigured, getSupabaseClient } from './supabaseClient';
import { parseExcelDobDDMMYYYY } from '../utils/validators';

export interface SyncEngineStatus {
  isOnline: boolean;
  isSimulatedOffline: boolean;
  syncState: SyncState;
  pendingCount: number;
  lastSyncTime: string | null;
  lastSyncError: string | null;
  failedCount: number;
}

type StatusListener = (status: SyncEngineStatus) => void;

export interface WritePermissionCheckResult {
  ok: boolean;
  errorType?: 'RLS' | 'UUID' | 'TABLE_MISSING' | 'NETWORK' | 'UNKNOWN';
  message: string;
  code?: string;
  details?: string | null;
}

function getActiveSchoolScope(): { role: string | null; schoolId: string | null } {
  if (typeof window === 'undefined') return { role: null, schoolId: null };
  const role = sessionStorage.getItem('erp_active_role') || localStorage.getItem('erp_active_role');
  const schoolId = sessionStorage.getItem('erp_active_school') || localStorage.getItem('erp_active_school');
  if (role === 'PLATFORM_ADMIN' || !schoolId) {
    return { role, schoolId: null };
  }
  return { role, schoolId };
}

class SyncEngine {
  private isSimulatedOffline: boolean = false;
  private syncState: SyncState = 'SAVED_LOCAL';
  private lastSyncTime: string | null = null;
  private lastSyncError: string | null = null;
  private listeners: Set<StatusListener> = new Set();
  private isSyncing: boolean = false;
  private hasInitialFullPushDone: boolean = false;
  private activeSyncPromise: Promise<{ success: boolean; syncedCount: number; errors: string[] }> | null = null;
  private activePullPromise: Promise<{ success: boolean; message: string; counts: Record<string, number> }> | null = null;
  private autoSyncTimer: any = null;

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.handleNetworkChange());
      window.addEventListener('offline', () => this.handleNetworkChange());
      this.lastSyncTime = localStorage.getItem('last_sync_timestamp') || new Date().toISOString();

      // Periodic background sync heartbeat (every 10s) to flush any pending/failed queue items
      setInterval(() => {
        if (this.getStatus().isOnline && isSupabaseConfigured() && !this.isSyncing) {
          this.triggerAutoSync();
        }
      }, 10000);
    }
  }

  public subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => this.listeners.delete(listener);
  }

  private notify() {
    const status = this.getStatus();
    this.listeners.forEach((fn) => fn(status));
  }

  public getStatus(): SyncEngineStatus {
    const realOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    const effectiveOnline = realOnline && !this.isSimulatedOffline;

    return {
      isOnline: effectiveOnline,
      isSimulatedOffline: this.isSimulatedOffline,
      syncState: this.syncState,
      pendingCount: 0,
      lastSyncTime: this.lastSyncTime,
      lastSyncError: this.lastSyncError,
      failedCount: 0,
    };
  }

  public toggleSimulatedOffline(forcedState?: boolean): boolean {
    this.isSimulatedOffline = forcedState !== undefined ? forcedState : !this.isSimulatedOffline;
    this.handleNetworkChange();
    return this.isSimulatedOffline;
  }

  public handleNetworkChange() {
    const status = this.getStatus();
    if (status.isOnline) {
      console.log('Internet connected: Automatically initiating cloud synchronization...');
      this.scheduleAutoSync(300);
    } else {
      console.log('Internet disconnected: Operating in offline mode. Changes saved locally to IndexedDB.');
      this.syncState = 'WAITING_INTERNET';
      this.notify();
    }
  }

  public scheduleAutoSync(delayMs: number = 40) {
    if (typeof window === 'undefined') return;
    if (this.autoSyncTimer) clearTimeout(this.autoSyncTimer);
    this.autoSyncTimer = setTimeout(() => {
      this.triggerAutoSync();
    }, delayMs);
  }

  public async enqueueOperations(
    ops: Omit<SyncOperation, 'op_id' | 'timestamp' | 'status' | 'retry_count'>[]
  ): Promise<SyncOperation[]> {
    if (ops.length === 0) return [];
    const now = Date.now();
    const isoNow = new Date(now).toISOString();
    const fullOps: SyncOperation[] = ops.map((op, idx) => ({
      ...op,
      op_id: `op_${now}_${idx}_${Math.random().toString(36).substring(2, 8)}`,
      timestamp: isoNow,
      status: 'PENDING',
      retry_count: 0,
    }));

    await erpLocalDB.updateState((latest) => ({
      ...latest,
      syncQueue: [...(latest.syncQueue || []), ...fullOps],
    }));

    if (this.getStatus().isOnline && isSupabaseConfigured()) {
      this.scheduleAutoSync(25);
    } else {
      this.syncState = 'WAITING_INTERNET';
      this.notify();
    }

    return fullOps;
  }

  public async enqueueOperation(
    op: Omit<SyncOperation, 'op_id' | 'timestamp' | 'status' | 'retry_count'>
  ): Promise<SyncOperation> {
    const [created] = await this.enqueueOperations([op]);
    return created;
  }

  /**
   * Tests actual WRITE capability against the Supabase database.
   * Diagnoses RLS blocks (42501), UUID mismatches (22P02), or missing tables.
   */
  public async testCloudWritePermission(): Promise<WritePermissionCheckResult> {
    if (!isSupabaseConfigured()) {
      return {
        ok: false,
        errorType: 'NETWORK',
        message: 'Cloud credentials are not configured or invalid.',
      };
    }

    const client = getSupabaseClient();
    const probeId = `__probe_${Date.now()}__`;
    const probeUdise = `probe_${Math.random().toString(36).substring(2, 8)}`;

    try {
      // 1. First test SELECT permission
      const { error: readErr } = await client.from('schools').select('id').limit(1);
      if (readErr) {
        if (readErr.code === 'PGRST204' || readErr.message.includes('Could not find')) {
          return {
            ok: false,
            errorType: 'TABLE_MISSING',
            message: 'Tables do not exist in Cloud yet. Please run the SQL Setup Script in your Cloud SQL Editor.',
            code: readErr.code,
            details: readErr.details,
          };
        }
        return {
          ok: false,
          errorType: 'NETWORK',
          message: `Read check failed: ${readErr.message}`,
          code: readErr.code,
          details: readErr.details,
        };
      }

      // 2. Test actual UPSERT / WRITE permission with alphanumeric string ID
      const { error: writeErr } = await client.from('schools').upsert({
        id: probeId,
        udise: probeUdise,
        name: 'Probe Connection Check School',
        hm_name: 'Probe',
        hm_phone: '9999999999',
        taluk: 'Diagnostics',
        district: 'Diagnostics',
        state: 'Karnataka',
        status: 'ACTIVE',
      });

      if (writeErr) {
        // Diagnosis based on Postgres error code
        if (writeErr.code === '42501' || writeErr.message.includes('row-level security')) {
          return {
            ok: false,
            errorType: 'RLS',
            message:
              'Row Level Security (RLS) is enabled in Cloud and blocking cloud writes. Please run fix_supabase_schema.sql in your Cloud SQL Editor to disable RLS and allow writes.',
            code: writeErr.code,
            details: writeErr.details,
          };
        }

        if (writeErr.code === '22P02' || writeErr.message.includes('uuid')) {
          return {
            ok: false,
            errorType: 'UUID',
            message:
              'Cloud tables have UUID primary keys instead of VARCHAR identifiers. Please run fix_supabase_schema.sql in your Cloud SQL Editor to recreate tables with VARCHAR support.',
            code: writeErr.code,
            details: writeErr.details,
          };
        }

        return {
          ok: false,
          errorType: 'UNKNOWN',
          message: `Write check failed (${writeErr.code}): ${writeErr.message}`,
          code: writeErr.code,
          details: writeErr.details,
        };
      }

      // 3. Clean up probe row
      await client.from('schools').delete().eq('id', probeId);

      return {
        ok: true,
        message: 'Verified! Cloud read & write access is fully operational.',
      };
    } catch (err: any) {
      return {
        ok: false,
        errorType: 'NETWORK',
        message: `Network or client connection failure: ${err?.message || 'Check your internet connection'}`,
      };
    }
  }

  public async flushSync(
    fullPush: boolean = false
  ): Promise<{ success: boolean; syncedCount: number; errors: string[] }> {
    if (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => {});
    }
    return this.triggerAutoSync({ fullPush });
  }

  public async triggerAutoSync(
    options?: { fullPush?: boolean }
  ): Promise<{ success: boolean; syncedCount: number; errors: string[] }> {
    if (this.activeSyncPromise) return this.activeSyncPromise;
    const status = this.getStatus();

    if (!status.isOnline) {
      this.syncState = 'WAITING_INTERNET';
      this.notify();
      return { success: false, syncedCount: 0, errors: ['Offline'] };
    }

    if (!isSupabaseConfigured()) {
      this.syncState = 'SAVED_LOCAL';
      this.notify();
      return { success: true, syncedCount: 0, errors: [] };
    }

    const shouldFullPush = Boolean(options?.fullPush);

    const runSync = async (): Promise<{ success: boolean; syncedCount: number; errors: string[] }> => {
      this.isSyncing = true;
      this.syncState = 'SAVING';
      this.notify();

      const errors: string[] = [];
      let syncedCount = 0;

      try {
        const state = await erpLocalDB.loadState();
        const pendingOps = state.syncQueue.filter((op) => op.status === 'PENDING' || op.status === 'FAILED');
        const client = getSupabaseClient();

        // 1. Batch pending student CREATE/UPDATE ops in parallel chunks
        const studentUpsertOps = pendingOps.filter(
          (op) => op.entity_type === 'students' && (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
        );
        const marksUpsertOps = pendingOps.filter(
          (op) => op.entity_type === 'marks' && (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
        );
        const ccUpsertOps = pendingOps.filter(
          (op) => op.entity_type === 'cocurricular' && (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
        );
        const otherOps = pendingOps.filter(
          (op) =>
            !(
              (op.entity_type === 'students' || op.entity_type === 'marks' || op.entity_type === 'cocurricular') &&
              (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
            )
        );

        const queuePromises: Promise<void>[] = [];

        if (studentUpsertOps.length > 0) {
          queuePromises.push(
            (async () => {
              const studentPayloads = studentUpsertOps
                .map((op) => formatForSupabase('students', op.data))
                .filter((row) => row && row.id);
              const batchRes = await upsertStudentsResilient(client, studentPayloads);

              const failedOps = studentUpsertOps.filter((op) => !batchRes.syncedIds.has(op.record_id));
              const apiErrors: string[] = [];
              if (failedOps.length > 0) {
                try {
                  const apiRes = await fetch('/api/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      operations: failedOps.map((op) => ({
                        op_id: op.op_id,
                        idempotency_key: op.idempotency_key,
                        entity_type: op.entity_type,
                        record_id: op.record_id,
                        operation_type: op.operation_type,
                        data: formatForSupabase('students', op.data),
                      })),
                    }),
                  });
                  if (apiRes.ok) {
                    const json = await apiRes.json();
                    const resList = json?.results || [];
                    resList.forEach((r: any, idx: number) => {
                      const matched = failedOps[idx] || failedOps.find((o) => (r.op_id && o.op_id === r.op_id) || (r.idempotency_key && o.idempotency_key === r.idempotency_key));
                      if (r.status === 'SUCCESS') {
                        if (matched) batchRes.syncedIds.add(matched.record_id);
                      } else if (r.error) {
                        apiErrors.push(`students (/api/sync): ${r.error}`);
                      }
                    });
                  } else {
                    apiErrors.push(`students (/api/sync HTTP ${apiRes.status})`);
                  }
                } catch (e: any) {
                  apiErrors.push(`students (/api/sync): ${e?.message || 'network error'}`);
                }
              }

              const stillFailed = studentUpsertOps.some((op) => !batchRes.syncedIds.has(op.record_id));
              if (stillFailed) errors.push(...(apiErrors.length > 0 ? apiErrors : batchRes.errors));

              for (const op of studentUpsertOps) {
                if (batchRes.syncedIds.has(op.record_id)) {
                  op.status = 'SYNCED';
                  syncedCount++;
                } else {
                  op.status = 'FAILED';
                  op.retry_count = (op.retry_count || 0) + 1;
                }
              }
            })()
          );
        }

        if (marksUpsertOps.length > 0) {
          queuePromises.push(
            (async () => {
              const markMap = new Map<string, any>();
              marksUpsertOps.forEach((op) => {
                const payload = formatForSupabase('assessment_records', op.data);
                if (!payload || !payload.student_id) return;
                const key = `${payload.school_id}_${payload.academic_year}_${payload.student_id}_${payload.subject_name}_${payload.assessment_type}`;
                markMap.set(key, payload);
              });
              const dedupedMarks = Array.from(markMap.values());
              const batchRes = await upsertAssessmentMarksResilient(client, dedupedMarks);

              const failedMarksOps = marksUpsertOps.filter((op) => {
                const p = formatForSupabase('assessment_records', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}_${p.subject_name}_${p.assessment_type}`;
                return !batchRes.syncedKeys.has(key);
              });
              if (failedMarksOps.length > 0) {
                try {
                  const apiRes = await fetch('/api/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      operations: failedMarksOps.map((op) => ({
                        op_id: op.op_id,
                        idempotency_key: op.idempotency_key,
                        entity_type: op.entity_type,
                        record_id: op.record_id,
                        operation_type: op.operation_type,
                        data: formatForSupabase('assessment_records', op.data),
                      })),
                    }),
                  });
                  if (apiRes.ok) {
                    const json = await apiRes.json();
                    for (const r of json?.results || []) {
                      if (r.status === 'SUCCESS') {
                        const matched = failedMarksOps.find((o) => o.op_id === r.op_id);
                        if (matched) {
                          const p = formatForSupabase('assessment_records', matched.data);
                          batchRes.syncedKeys.add(`${p.school_id}_${p.academic_year}_${p.student_id}_${p.subject_name}_${p.assessment_type}`);
                        }
                      }
                    }
                  }
                } catch {}
              }

              const stillFailedMarks = marksUpsertOps.some((op) => {
                const p = formatForSupabase('assessment_records', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}_${p.subject_name}_${p.assessment_type}`;
                return !batchRes.syncedKeys.has(key);
              });
              if (stillFailedMarks) errors.push(...batchRes.errors);
              for (const op of marksUpsertOps) {
                const p = formatForSupabase('assessment_records', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}_${p.subject_name}_${p.assessment_type}`;
                if (batchRes.syncedKeys.has(key)) {
                  op.status = 'SYNCED';
                  syncedCount++;
                } else {
                  op.status = 'FAILED';
                  op.retry_count = (op.retry_count || 0) + 1;
                }
              }
            })()
          );
        }

        if (ccUpsertOps.length > 0) {
          queuePromises.push(
            (async () => {
              const ccMap = new Map<string, any>();
              ccUpsertOps.forEach((op) => {
                const payload = formatForSupabase('co_curricular_grades', op.data);
                if (!payload || !payload.student_id) return;
                ccMap.set(`${payload.school_id}_${payload.academic_year}_${payload.student_id}`, payload);
              });
              const dedupedCC = Array.from(ccMap.values());
              const batchRes = await upsertCoCurricularResilient(client, dedupedCC);

              const failedCCOps = ccUpsertOps.filter((op) => {
                const p = formatForSupabase('co_curricular_grades', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}`;
                return !batchRes.syncedKeys.has(key);
              });
              if (failedCCOps.length > 0) {
                try {
                  const apiRes = await fetch('/api/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      operations: failedCCOps.map((op) => ({
                        op_id: op.op_id,
                        idempotency_key: op.idempotency_key,
                        entity_type: op.entity_type,
                        record_id: op.record_id,
                        operation_type: op.operation_type,
                        data: formatForSupabase('co_curricular_grades', op.data),
                      })),
                    }),
                  });
                  if (apiRes.ok) {
                    const json = await apiRes.json();
                    for (const r of json?.results || []) {
                      if (r.status === 'SUCCESS') {
                        const matched = failedCCOps.find((o) => o.op_id === r.op_id);
                        if (matched) {
                          const p = formatForSupabase('co_curricular_grades', matched.data);
                          batchRes.syncedKeys.add(`${p.school_id}_${p.academic_year}_${p.student_id}`);
                        }
                      }
                    }
                  }
                } catch {}
              }

              const stillFailedCC = ccUpsertOps.some((op) => {
                const p = formatForSupabase('co_curricular_grades', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}`;
                return !batchRes.syncedKeys.has(key);
              });
              if (stillFailedCC) errors.push(...batchRes.errors);
              for (const op of ccUpsertOps) {
                const p = formatForSupabase('co_curricular_grades', op.data);
                const key = `${p.school_id}_${p.academic_year}_${p.student_id}`;
                if (batchRes.syncedKeys.has(key)) {
                  op.status = 'SYNCED';
                  syncedCount++;
                } else {
                  op.status = 'FAILED';
                  op.retry_count = (op.retry_count || 0) + 1;
                }
              }
            })()
          );
        }

        // 2. Execute all other pending ops concurrently
        for (const op of otherOps) {
          queuePromises.push(
            (async () => {
              try {
                const tableName = getSupabaseTableName(op.entity_type);
                if (tableName === 'transfer_certificates') {
                  op.status = 'SYNCED';
                  syncedCount++;
                  return;
                }
                const payload = formatForSupabase(tableName, op.data);

                const res: { error: any } = { error: null };
                if (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE') {
                  const upsertOptions: any = {};
                  if (tableName === 'assessment_records') {
                    upsertOptions.onConflict = 'school_id,academic_year,student_id,subject_name,assessment_type';
                  } else if (tableName === 'co_curricular_grades') {
                    upsertOptions.onConflict = 'school_id,academic_year,student_id';
                  } else if (tableName === 'students') {
                    upsertOptions.onConflict = 'id';
                  }
                  const { error } = await client.from(tableName).upsert(payload, upsertOptions);
                  res.error = error;
                } else if (op.operation_type === 'DELETE') {
                  if (tableName === 'users') {
                    await client.from('faculty_assignments').delete().eq('faculty_id', op.record_id);
                  } else if (tableName === 'students') {
                    await client.from('assessment_records').delete().eq('student_id', op.record_id);
                    await client.from('assessments').delete().eq('student_id', op.record_id);
                    await client.from('attendance').delete().eq('student_id', op.record_id);
                    await client.from('co_curricular_grades').delete().eq('student_id', op.record_id);
                  }
                  const { error } = await client.from(tableName).delete().eq('id', op.record_id);
                  res.error = error;
                }

                if (res.error) {
                  // Fallback to server-side /api/sync (uses SUPABASE_SERVICE_ROLE_KEY to bypass RLS)
                  try {
                    const apiRes = await fetch('/api/sync', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        operations: [{
                          op_id: op.op_id,
                          idempotency_key: op.idempotency_key,
                          entity_type: op.entity_type,
                          record_id: op.record_id,
                          operation_type: op.operation_type,
                          data: payload,
                        }],
                      }),
                    });
                    if (apiRes.ok) {
                      const json = await apiRes.json();
                      const first = json?.results?.[0];
                      if (first?.status === 'SUCCESS') {
                        res.error = null;
                      }
                    }
                  } catch {}
                }

                if (res.error) {
                  console.error(`Auto-sync item rejected (${tableName}):`, res.error.message);
                  op.status = 'FAILED';
                  op.retry_count = (op.retry_count || 0) + 1;
                  errors.push(`${op.entity_type}: ${res.error.message}`);
                } else {
                  op.status = 'SYNCED';
                  syncedCount++;
                }
              } catch (err: any) {
                console.warn(`Auto-sync exception (${op.entity_type}):`, err?.message);
                op.status = 'FAILED';
                op.retry_count = (op.retry_count || 0) + 1;
                errors.push(`${op.entity_type}: ${err?.message}`);
              }
            })()
          );
        }

        if (queuePromises.length > 0) {
          await Promise.all(queuePromises);

          const syncedOpIds = new Set(pendingOps.filter((op) => op.status === 'SYNCED').map((op) => op.op_id));
          const failedOpsMap = new Map(pendingOps.filter((op) => op.status === 'FAILED').map((op) => [op.op_id, op]));
          await erpLocalDB.updateState((latest) => ({
            ...latest,
            syncQueue: (latest.syncQueue || [])
              .filter((op) => !syncedOpIds.has(op.op_id))
              .map((op) => failedOpsMap.get(op.op_id) || op),
          }));
        }

        // Run full pull on initial startup or explicit manual sync
        // All local writes/deletes are flushed via pendingOps (/api/sync with service role)
        if (shouldFullPush) {
          try {
            await this.pullCloudDataToLocal();
          } catch (pullErr: any) {
            console.warn('Background auto-pull from cloud:', pullErr?.message);
          }
          this.hasInitialFullPushDone = true;
        }

        if (errors.length > 0) {
          this.syncState = 'SYNC_FAILED';
          this.lastSyncError = errors.join('; ');
        } else {
          this.syncState = 'SYNCED_CLOUD';
          this.lastSyncError = null;
          this.lastSyncTime = new Date().toISOString();
          if (typeof window !== 'undefined') {
            localStorage.setItem('last_sync_timestamp', this.lastSyncTime);
          }
        }

        this.notify();

        return {
          success: errors.length === 0,
          syncedCount,
          errors,
        };
      } catch (err: any) {
        console.warn('Auto-sync caught error:', err?.message);
        this.syncState = 'SYNC_FAILED';
        this.lastSyncError = err?.message || 'Sync error';
        this.notify();
        return { success: false, syncedCount: 0, errors: [this.lastSyncError || 'Sync error'] };
      } finally {
        this.isSyncing = false;
        this.activeSyncPromise = null;
        this.notify();
      }
    };

    this.activeSyncPromise = runSync();
    return this.activeSyncPromise;
  }

  /**
   * Pushes ALL local IndexedDB collections to Supabase Cloud.
   * Accurately verifies errors and updates counts ONLY on actual success.
   */
  public async pushAllLocalDataToCloud(
    onProgress?: (msg: string) => void
  ): Promise<{ success: boolean; message: string; counts: Record<string, number>; errors?: string[] }> {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        message: 'Cloud credentials are not configured or invalid. Please check your credentials.',
        counts: {},
      };
    }

    const client = getSupabaseClient();
    const state = await erpLocalDB.loadState();
    const counts: Record<string, number> = {};
    const syncErrors: string[] = [];

    try {
      const deletedIds = getDeletedRecordIds();
      const pendingDeleteIds = new Set(
        (state.syncQueue || [])
          .filter((op) => op.operation_type === 'DELETE')
          .map((op) => op.record_id)
      );
      const isDeleted = (id: string) => deletedIds.has(id) || pendingDeleteIds.has(id);

      const { schoolId: activeSchoolId } = getActiveSchoolScope();
      const matchesSchoolScope = (recSchoolId?: string | null) => !activeSchoolId || recSchoolId === activeSchoolId;

      // Phase 1 (Parallel): Core entities — schools, users, students
      onProgress?.('Uploading core school, faculty & student records in parallel...');
      await Promise.all([
        (async () => {
          const scopedSchools = (state.schools || []).filter((s) => matchesSchoolScope(s.id));
          if (scopedSchools.length === 0) return;
          const { error } = await client.from('schools').upsert(
            scopedSchools.map((s) => ({
              id: s.id,
              udise: s.udise,
              name: s.name,
              name_kannada: s.name_kannada || null,
              hm_name: s.hm_name,
              hm_name_kannada: s.hm_name_kannada || null,
              hm_phone: s.hm_phone,
              email: s.email || null,
              taluk: s.taluk,
              taluk_kannada: s.taluk_kannada || null,
              place: s.place || s.taluk || null,
              place_kannada: s.place_kannada || s.taluk_kannada || null,
              district: s.district,
              district_kannada: s.district_kannada || null,
              state: s.state || 'Karnataka',
              description: s.description || null,
              description_kannada: s.description_kannada || null,
              status: s.status,
              current_academic_year: s.current_academic_year,
              working_days_by_year: s.working_days_by_year || {},
              expiry_date: s.expiry_date || null,
            }))
          );
          if (error) syncErrors.push(`schools: ${error.message}`);
          else counts.schools = scopedSchools.length;
        })(),
        (async () => {
          if (!state.users || state.users.length === 0) return;
          const usersToSync = deduplicateUsers(
            state.users.filter(
              (u) =>
                !isDeleted(u.id) &&
                (!activeSchoolId || u.school_id === activeSchoolId) &&
                u.id !== '84b54247-a8a6-4fd5-be0b-741b98081f1f' &&
                u.id !== '78b1c9e4-ebf3-4d8d-a6b5-6abcd7d8b62f' &&
                u.id !== 'a0000000-0000-0000-0000-000000000001' &&
                u.id !== '4e4a6134-8cb7-4db0-bd7e-b92835698507' &&
                u.id !== '7b813a38-2c05-44bd-9de9-d5d39cab168c' &&
                u.id !== 'a320a97f-7358-4a87-93f9-1b3b3e274f33' &&
                (u.role !== 'PLATFORM_ADMIN' || u.email?.toLowerCase() === 'shikshaka.sathi.cce@gmail.com')
            )
          );
          if (usersToSync.length === 0) return;
          const { error } = await client.from('users').upsert(
            usersToSync.map((u) => formatForSupabase('users', u))
          );
          if (error) syncErrors.push(`users: ${error.message}`);
          else counts.users = usersToSync.length;
        })(),
        (async () => {
          if (!state.students || state.students.length === 0) return;
          const studentsToSync = deduplicateStudents(
            state.students.filter((st) => !isDeleted(st.id) && matchesSchoolScope(st.school_id))
          );
          if (studentsToSync.length === 0) return;
          const formattedStudents = studentsToSync.map((st) => formatForSupabase('students', st));
          const batchRes = await upsertStudentsResilient(client, formattedStudents);
          if (batchRes.errors.length > 0) {
            syncErrors.push(...batchRes.errors.slice(0, 5));
          }
          counts.students = batchRes.syncedIds.size;
        })(),
      ]);

      // Phase 2 (Parallel): Assessments, co-curricular, calendar, certificates & archives
      onProgress?.('Uploading assessments, certificates & logs in parallel...');
      await Promise.all([
        (async () => {
          const scopedAssessments = (state.assessments || []).filter((a) => matchesSchoolScope(a.school_id));
          if (scopedAssessments.length === 0) return;
          const formattedMarks = scopedAssessments.map((a) => formatForSupabase('assessment_records', a));
          const dedupedMarks: any[] = [];
          const seenMarkKeys = new Set<string>();
          for (const m of formattedMarks) {
            const k = `${m.school_id}_${m.academic_year}_${m.student_id}_${m.subject_name}_${m.assessment_type}`;
            if (!seenMarkKeys.has(k)) {
              seenMarkKeys.add(k);
              dedupedMarks.push(m);
            }
          }
          const batchRes = await upsertAssessmentMarksResilient(client, dedupedMarks);
          if (batchRes.errors.length > 0) syncErrors.push(batchRes.errors[0]);
          counts.assessments = batchRes.syncedKeys.size;
        })(),
        (async () => {
          const scopedCC = (state.coCurricular || []).filter((c) => matchesSchoolScope(c.school_id));
          if (scopedCC.length === 0) return;
          const formattedCC = scopedCC.map((c) => formatForSupabase('co_curricular_grades', c));
          const batchRes = await upsertCoCurricularResilient(client, formattedCC);
          if (batchRes.errors.length > 0) syncErrors.push(batchRes.errors[0]);
          counts.coCurricular = batchRes.syncedKeys.size;
        })(),
        (async () => {
          const scopedCal = (state.calendarEvents || []).filter((ev) => matchesSchoolScope(ev.school_id));
          if (scopedCal.length === 0) return;
          const calPayload = scopedCal.map((ev) => ({
            id: ev.id,
            school_id: ev.school_id,
            academic_year: ev.academic_year,
            title: ev.title,
            title_kannada: ev.title_kannada || null,
            description: ev.description || null,
            description_kannada: ev.description_kannada || null,
            date: ev.date,
            end_date: ev.end_date || null,
            category: ev.category,
            is_official: Boolean(ev.is_official),
            created_by: ev.created_by || null,
          }));
          let { error } = await client.from('academic_calendar_events').upsert(calPayload);
          if (error && error.message.includes('Could not find')) {
            const fallback = await client.from('academic_calendar').upsert(calPayload);
            error = fallback.error;
          }
          if (error) syncErrors.push(`calendar_events: ${error.message}`);
          else counts.calendarEvents = scopedCal.length;
        })(),
        (async () => {
          const scopedLogs = (state.studentAuditLogs || []).filter((log) => matchesSchoolScope(log.school_id));
          if (scopedLogs.length === 0) return;
          const { error } = await client.from('student_audit_logs').upsert(
            scopedLogs.map((log) => ({
              id: log.id,
              student_id: log.student_id,
              school_id: log.school_id,
              field_name: log.field_name,
              previous_value: log.previous_value !== undefined ? String(log.previous_value) : null,
              updated_value: log.updated_value !== undefined ? String(log.updated_value) : null,
              reason: log.reason,
              updated_by: log.updated_by,
              timestamp: log.timestamp || new Date().toISOString(),
              order_no: log.order_no || null,
              order_date: log.order_date || null,
              ordered_by: log.ordered_by || null,
              changed_by: log.changed_by || null,
            }))
          );
          if (error) syncErrors.push(`student_audit_logs: ${error.message}`);
          else counts.studentAuditLogs = scopedLogs.length;
        })(),
        (async () => {
          const scopedFS = (state.formerStudents || []).filter((fs) => matchesSchoolScope(fs.school_id));
          if (scopedFS.length === 0) return;
          const { error } = await client.from('former_students').upsert(
            scopedFS.map((fs) => ({
              id: fs.id,
              school_id: fs.school_id,
              student_id: fs.student_id,
              original_admission_no: fs.original_admission_no,
              student_name: fs.student_name,
              tc_id: fs.tc_id || null,
              tc_no: fs.tc_no,
              transfer_date: fs.transfer_date,
              class_at_transfer: Number(fs.class_at_transfer),
              academic_year: fs.academic_year,
              reason: fs.reason || null,
              correction_history: fs.correction_history || [],
            }))
          );
          if (error) syncErrors.push(`former_students: ${error.message}`);
          else counts.formerStudents = scopedFS.length;
        })(),
        (async () => {
          const scopedAch = (state.achievements || []).filter((a) => matchesSchoolScope(a.school_id));
          if (scopedAch.length === 0) return;
          const { error } = await client.from('school_achievements').upsert(
            scopedAch.map((a) => ({
              id: a.id,
              school_id: a.school_id,
              academic_year: a.academic_year,
              title: a.title,
              title_kannada: a.title_kannada || null,
              category: a.category,
              student_name: a.student_name,
              student_name_kannada: a.student_name_kannada || null,
              class_number: Number(a.class_number || 10),
              description: a.description || null,
              description_kannada: a.description_kannada || null,
              date: a.date,
              photo_url: a.photo_url || null,
            }))
          );
          if (error) syncErrors.push(`school_achievements: ${error.message}`);
          else counts.achievements = scopedAch.length;
        })(),
        (async () => {
          const scopedTCs = (state.transferCertificates || []).filter((tc) => matchesSchoolScope(tc.school_id));
          if (scopedTCs.length === 0) return;
          const tcMap = new Map<string, typeof scopedTCs[0]>();
          for (const tc of scopedTCs) {
            const tcKey = tc.tc_no?.trim() || `TC_${tc.id}`;
            tcMap.set(tcKey, { ...tc, tc_no: tcKey });
          }
          const deduplicatedTCs = Array.from(tcMap.values());
          const { error } = await client.from('transfer_certificates').upsert(
            deduplicatedTCs.map((tc) => ({
              id: tc.id,
              tc_no: tc.tc_no,
              school_id: tc.school_id,
              student_id: tc.student_id,
              sanchita_dakhale_no: tc.sanchita_dakhale_no || null,
              fee_discount: tc.fee_discount || null,
              scholarship: tc.scholarship || null,
              medical_test_info: tc.medical_test_info || null,
              last_attendance_date: tc.last_attendance_date || null,
              tc_application_date: tc.tc_application_date,
              tc_issue_date: tc.tc_issue_date,
              total_working_days: Number(tc.total_working_days || 220),
              days_attended: Number(tc.days_attended || 200),
              behaviour: tc.behaviour || 'Good',
              reason_for_leaving: 'Transfer Certificate Issued',
              promoted_to_higher_class: tc.whether_promoted === 'Yes',
            })),
            { onConflict: 'tc_no' }
          );
          if (error) {
            if (!(error.message?.includes('Could not find') && error.message?.includes('schema cache'))) {
              syncErrors.push(`transfer_certificates: ${error.message}`);
            }
          } else {
            counts.transferCertificates = deduplicatedTCs.length;
          }
        })(),
        (async () => {
          const scopedSCs = (state.studyCertificates || []).filter((sc) => matchesSchoolScope(sc.school_id));
          if (scopedSCs.length === 0) return;
          const certMap = new Map<string, typeof scopedSCs[0]>();
          for (const sc of scopedSCs) {
            const certKey = sc.certificate_no?.trim() || `SC_${sc.id}`;
            certMap.set(certKey, { ...sc, certificate_no: certKey });
          }
          const deduplicatedCerts = Array.from(certMap.values());
          const { error } = await client.from('study_certificates').upsert(
            deduplicatedCerts.map((sc) => ({
              id: sc.id,
              certificate_no: sc.certificate_no,
              school_id: sc.school_id,
              student_id: sc.student_id,
              purpose: 'Study & Conduct Verification',
              status_type: sc.status_type || 'Currently Studying',
              from_year: sc.academic_year || null,
              to_year: sc.academic_year || null,
              from_class: Number(sc.class_studying || 1),
              to_class: Number(sc.class_studying || 10),
              place_of_issue: sc.place_of_issue || null,
              issue_date: sc.issue_date,
              language: sc.language || 'EN',
            })),
            { onConflict: 'certificate_no' }
          );
          if (error) syncErrors.push(`study_certificates: ${error.message}`);
          else counts.studyCertificates = deduplicatedCerts.length;
        })(),
        (async () => {
          const scopedCW = (state.constructionWorks || []).filter((cw) => matchesSchoolScope(cw.school_id));
          if (scopedCW.length === 0) return;
          const { error } = await client.from('construction_works').upsert(
            scopedCW.map((cw) => ({
              id: cw.id,
              school_id: cw.school_id,
              academic_year: cw.academic_year,
              title: cw.title,
              title_kannada: cw.title_kannada || null,
              description: cw.description || null,
              description_kannada: cw.description_kannada || null,
              date: cw.date,
              estimated_cost: Number(cw.estimated_cost || 0),
              completion_status: cw.completion_status || 'IN_PROGRESS',
            }))
          );
          if (error) syncErrors.push(`construction_works: ${error.message}`);
          else counts.constructionWorks = scopedCW.length;
        })(),
        (async () => {
          const scopedSDMC = (state.sdmcMeetings || []).filter((sm) => matchesSchoolScope(sm.school_id));
          if (scopedSDMC.length === 0) return;
          const { error } = await client.from('sdmc_meetings').upsert(
            scopedSDMC.map((sm) => ({
              id: sm.id,
              school_id: sm.school_id,
              academic_year: sm.academic_year,
              title: sm.title,
              title_kannada: sm.title_kannada || null,
              date: sm.date,
              agenda: sm.agenda || null,
              agenda_kannada: sm.agenda_kannada || null,
              summary: sm.summary || null,
              summary_kannada: sm.summary_kannada || null,
              decisions_taken: sm.decisions_taken || null,
              decisions_taken_kannada: sm.decisions_taken_kannada || null,
            }))
          );
          if (error) syncErrors.push(`sdmc_meetings: ${error.message}`);
          else counts.sdmcMeetings = scopedSDMC.length;
        })(),
        (async () => {
          const scopedGallery = (state.gallery || []).filter((g: any) => matchesSchoolScope(g.school_id));
          if (scopedGallery.length === 0) return;
          const { error } = await client.from('school_gallery').upsert(
            scopedGallery.map((g: any) => ({
              id: g.id,
              school_id: g.school_id,
              academic_year: g.academic_year,
              title: g.title,
              title_kannada: g.title_kannada || null,
              description: g.description || null,
              description_kannada: g.description_kannada || null,
              date: g.date,
              photo_url: g.photo_url || g.photoUrl || null,
            }))
          );
          if (error) syncErrors.push(`school_gallery: ${error.message}`);
          else counts.gallery = scopedGallery.length;
        })(),
      ]);

      const isCompleteSuccess = syncErrors.length === 0;
      this.syncState = isCompleteSuccess ? 'SYNCED_CLOUD' : 'SYNC_FAILED';
      this.lastSyncError = isCompleteSuccess ? null : syncErrors.join(' | ');
      this.lastSyncTime = new Date().toISOString();

      if (typeof window !== 'undefined') {
        localStorage.setItem('last_sync_timestamp', this.lastSyncTime);
      }
      this.notify();

      let message = 'All local records successfully synced to Cloud!';
      if (!isCompleteSuccess) {
        const isRlsError = syncErrors.some((e) => e.includes('row-level security') || e.includes('42501'));
        const isUuidError = syncErrors.some((e) => e.includes('uuid') || e.includes('22P02'));

        if (isRlsError) {
          message =
            'Cloud write blocked by Cloud Row-Level Security (RLS). Please run fix_supabase_schema.sql in your Cloud SQL Editor.';
        } else if (isUuidError) {
          message =
            'Cloud write blocked by UUID column type mismatch in Cloud. Please run fix_supabase_schema.sql in your Cloud SQL Editor.';
        } else {
          message = `Cloud sync encountered errors in: ${syncErrors.join(', ')}`;
        }
      }

      return {
        success: isCompleteSuccess,
        message,
        counts,
        errors: syncErrors,
      };
    } catch (err: any) {
      console.warn('Push all notice:', err?.message);
      this.syncState = 'SYNC_FAILED';
      this.lastSyncError = err?.message || 'Notice during cloud sync';
      this.notify();
      return {
        success: false,
        message: err?.message || 'Error occurred during cloud sync',
        counts,
        errors: [err?.message || 'Unknown error'],
      };
    }
  }

  public subscribeRealtime(onRemoteChange: (tables?: string[]) => void): () => void {
    if (typeof window === 'undefined' || !isSupabaseConfigured()) {
      return () => {};
    }

    const client = getSupabaseClient();
    let debounceTimer: any = null;
    const changedTables = new Set<string>();
    const triggerDebounced = (tableName: string) => {
      changedTables.add(tableName);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        const list = Array.from(changedTables);
        changedTables.clear();
        onRemoteChange(list);
      }, 200);
    };

    try {
      const channel = client
        .channel(`erp_realtime_${Math.random().toString(36).substring(2, 8)}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'students' }, () => triggerDebounced('students'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'assessment_records' }, () =>
          triggerDebounced('assessment_records')
        )
        .on('postgres_changes', { event: '*', schema: 'public', table: 'co_curricular_grades' }, () =>
          triggerDebounced('co_curricular_grades')
        )
        .on('postgres_changes', { event: '*', schema: 'public', table: 'users' }, () => triggerDebounced('users'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'former_students' }, () =>
          triggerDebounced('former_students')
        )
        .on('postgres_changes', { event: '*', schema: 'public', table: 'schools' }, () => triggerDebounced('schools'))
        .subscribe();

      return () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        client.removeChannel(channel).catch(() => {});
      };
    } catch {
      return () => {};
    }
  }

  /**
   * Pulls data from Cloud down into local storage state (supports school scoping and selective tables).
   */
  public async pullCloudDataToLocal(
    optionsOrProgress?: ((msg: string) => void) | { onProgress?: (msg: string) => void; tables?: string[] }
  ): Promise<{ success: boolean; message: string; counts: Record<string, number> }> {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        message: 'Cloud credentials are not configured or invalid.',
        counts: {},
      };
    }

    const onProgress =
      typeof optionsOrProgress === 'function' ? optionsOrProgress : optionsOrProgress?.onProgress;
    const requestedTables =
      typeof optionsOrProgress === 'object' && optionsOrProgress?.tables?.length
        ? new Set(optionsOrProgress.tables)
        : null;
    const shouldPull = (tbl: string) => !requestedTables || requestedTables.has(tbl);

    if (this.activePullPromise && !requestedTables) return this.activePullPromise;

    const { schoolId: activeSchoolId } = getActiveSchoolScope();
    const skippedRes = Promise.resolve({ data: null, error: null } as { data: any[] | null; error: any });
    const scopedSelect = (table: string, schoolCol = 'school_id') => {
      if (!shouldPull(table)) return skippedRes;
      const client = getSupabaseClient();
      const q = client.from(table).select('*');
      return activeSchoolId ? q.eq(schoolCol, activeSchoolId) : q;
    };

    const runPull = async (): Promise<{ success: boolean; message: string; counts: Record<string, number> }> => {
      const client = getSupabaseClient();
      const counts: Record<string, number> = {};

      try {
        onProgress?.('Fetching cloud records...');
      const [
        schoolsRes,
        usersRes,
        studentsRes,
        marksRes,
        ccRes,
        fsRes,
        tcRes,
        studyRes,
        calRes,
        logRes,
        achRes,
      ] = await Promise.all([
        scopedSelect('schools', 'id'),
        scopedSelect('users', 'school_id'),
        shouldPull('students') ? fetchAllCloudStudents(client, activeSchoolId) : skippedRes,
        scopedSelect('assessment_records'),
        scopedSelect('co_curricular_grades'),
        scopedSelect('former_students'),
        scopedSelect('transfer_certificates'),
        scopedSelect('study_certificates'),
        scopedSelect('academic_calendar_events'),
        scopedSelect('student_audit_logs'),
        scopedSelect('school_achievements'),
      ]);

      if (schoolsRes.error || !schoolsRes.data || schoolsRes.data.length === 0) {
        try {
          const apiRes = await fetch('/api/sync?scope=platform_admin');
          if (apiRes.ok) {
            const json = await apiRes.json();
            if (Array.isArray(json?.schools) && json.schools.length > 0) {
              schoolsRes.data = json.schools;
              schoolsRes.error = null;
            }
          }
        } catch {}
      }

      await erpLocalDB.updateState((latestState) => {
        const currentState: ERPStorageState = { ...latestState };
        const deletedIds = getDeletedRecordIds();
        const pendingDeleteIds = new Set(
          (currentState.syncQueue || [])
            .filter((op) => op.operation_type === 'DELETE')
            .map((op) => op.record_id)
        );
        const isDeleted = (id: string) => deletedIds.has(id) || pendingDeleteIds.has(id);

        // 1. Schools
        const { data: schoolsData, error: sErr } = schoolsRes;
        if (!sErr && schoolsData && schoolsData.length > 0) {
          const cloudMap = new Map(schoolsData.map((s: any) => [s.id, s]));
          const pendingSchoolCreateIds = new Set(
            (currentState.syncQueue || [])
              .filter((op) => (op.status === 'PENDING' || op.status === 'FAILED') && op.entity_type === 'school' && op.operation_type === 'CREATE')
              .map((op) => op.record_id)
          );
          const mergedSchools: typeof currentState.schools = [];
          currentState.schools.forEach((localSchool) => {
            const cloudSchool = cloudMap.get(localSchool.id);
            if (!cloudSchool) {
              if (activeSchoolId || pendingSchoolCreateIds.has(localSchool.id)) {
                mergedSchools.push(localSchool);
              }
              return;
            }
            cloudMap.delete(localSchool.id);
            const localTime = new Date(localSchool.updated_at || 0).getTime();
            const cloudTime = new Date(cloudSchool.updated_at || 0).getTime();
            mergedSchools.push(localTime >= cloudTime ? localSchool : { ...localSchool, ...cloudSchool });
          });
          // Append any new schools from cloud not present locally
          for (const remainingCloudSchool of cloudMap.values()) {
            mergedSchools.push(remainingCloudSchool as any);
          }
          currentState.schools = mergedSchools;
          counts.schools = schoolsData.length;
        }

        // 2. Users (prune cloud-deleted users within active scope while keeping pending local creations/updates)
        const { data: rawUsersData, error: uErr } = usersRes;
        if (!uErr && rawUsersData && rawUsersData.length > 0) {
          const usersData = rawUsersData.filter(
            (u: any) =>
              !isDeleted(u.id) &&
              u.id !== '84b54247-a8a6-4fd5-be0b-741b98081f1f' &&
              u.id !== '78b1c9e4-ebf3-4d8d-a6b5-6abcd7d8b62f' &&
              u.id !== 'a0000000-0000-0000-0000-000000000001' &&
              u.id !== '4e4a6134-8cb7-4db0-bd7e-b92835698507' &&
              u.id !== '7b813a38-2c05-44bd-9de9-d5d39cab168c' &&
              u.id !== 'a320a97f-7358-4a87-93f9-1b3b3e274f33' &&
              (u.role !== 'PLATFORM_ADMIN' || u.email?.toLowerCase() === 'shikshaka.sathi.cce@gmail.com')
          );
          const pendingUserUpsertIds = new Set(
            (currentState.syncQueue || [])
              .filter(
                (op) =>
                  (op.status === 'PENDING' || op.status === 'FAILED') &&
                  op.entity_type === 'faculty' &&
                  (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
              )
              .map((op) => op.record_id)
          );
          const existingIds = new Set(usersData.map((u: any) => u.id));
          const kept: typeof currentState.users = [];
          const removedUserIds = new Set<string>();

          for (const u of currentState.users) {
            if (
              isDeleted(u.id) ||
              (u.role === 'PLATFORM_ADMIN' && u.email?.toLowerCase() !== 'shikshaka.sathi.cce@gmail.com')
            ) {
              removedUserIds.add(u.id);
              continue;
            }
            if (existingIds.has(u.id)) {
              continue;
            }
            const inSyncedScope = !activeSchoolId || u.school_id === activeSchoolId;
            if (!inSyncedScope || pendingUserUpsertIds.has(u.id) || (u.role === 'PLATFORM_ADMIN' && u.email?.toLowerCase() === 'shikshaka.sathi.cce@gmail.com')) {
              kept.push(u);
            } else {
              removedUserIds.add(u.id);
            }
          }

          currentState.users = deduplicateUsers([...usersData, ...kept], true);
          if (removedUserIds.size > 0) {
            currentState.facultyAssignments = (currentState.facultyAssignments || []).filter(
              (fa) => !removedUserIds.has(fa.faculty_id)
            );
          }
          counts.users = usersData.length;
        }

        // 3. Students (prune cloud-deleted students within active scope while keeping pending local creations/updates)
        const { data: studentsData, error: stErr } = studentsRes;
        if (shouldPull('students') && !stErr && Array.isArray(studentsData)) {
          const normalizedStudents = studentsData
            .filter((st: any) => !isDeleted(st.id))
            .map((st: any) => ({
              ...st,
              medium_of_instruction: st.medium_of_instruction || st.medium || 'Kannada',
              admission_date: st.admission_date || '2024-06-01',
              cwsn: Boolean(st.cwsn),
              class_number: Number(st.class_number),
              status: st.status || 'ACTIVE',
            }));
          const pendingStudentUpsertIds = new Set(
            (currentState.syncQueue || [])
              .filter(
                (op) =>
                  (op.status === 'PENDING' || op.status === 'FAILED') &&
                  op.entity_type === 'students' &&
                  (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE')
              )
              .map((op) => op.record_id)
          );
          const existingIds = new Set(normalizedStudents.map((st: any) => st.id));
          const kept = currentState.students.filter((st) => {
            if (isDeleted(st.id) || existingIds.has(st.id)) return false;
            const inSyncedScope = !activeSchoolId || st.school_id === activeSchoolId;
            return !inSyncedScope || pendingStudentUpsertIds.has(st.id);
          });
          currentState.students = deduplicateStudents([...normalizedStudents, ...kept], true);
          counts.students = normalizedStudents.length;
        }

        // 4. Assessment Records (normalize numeric fields and preserve local component breakdown & pending saves)
        const { data: marksData, error: mErr } = marksRes;
        if (!mErr && marksData && marksData.length > 0) {
          const getMarkKey = (m: any) =>
            `${m.school_id}_${m.academic_year}_${m.student_id}_${m.subject_name}_${m.assessment_type}`;
          const pendingMarkKeys = new Set(
            (currentState.syncQueue || [])
              .filter(
                (op) =>
                  (op.status === 'PENDING' || op.status === 'FAILED') &&
                  op.entity_type === 'marks' &&
                  op.data
              )
              .map((op) => getMarkKey(op.data))
          );
          const localByKey = new Map<string, any>();
          const localById = new Map<string, any>();
          (currentState.assessments || []).forEach((m: any) => {
            localById.set(m.id, m);
            localByKey.set(getMarkKey(m), m);
          });

          const mergedMarksMap = new Map<string, any>();
          marksData.forEach((cloudMark: any) => {
            const key = getMarkKey(cloudMark);
            const localMatch = localById.get(cloudMark.id) || localByKey.get(key);
            if (localMatch && pendingMarkKeys.has(key)) {
              mergedMarksMap.set(key, localMatch);
              return;
            }
            const merged = {
              ...cloudMark,
              class_number: Number(cloudMark.class_number ?? localMatch?.class_number ?? 1) || 1,
              total_marks: Number(cloudMark.total_marks ?? 0) || 0,
              max_marks: Number(cloudMark.max_marks ?? localMatch?.max_marks ?? 50) || 50,
              attendance_count: Number(cloudMark.attendance_count ?? localMatch?.attendance_count ?? 0) || 0,
              primary_fa: cloudMark.primary_fa ?? localMatch?.primary_fa,
              primary_sa: cloudMark.primary_sa ?? localMatch?.primary_sa,
              high_school_fa: cloudMark.high_school_fa ?? localMatch?.high_school_fa,
              high_school_sa: cloudMark.high_school_sa ?? localMatch?.high_school_sa,
            };
            mergedMarksMap.set(key, merged);
          });

          (currentState.assessments || []).forEach((localMark: any) => {
            const key = getMarkKey(localMark);
            if (!mergedMarksMap.has(key)) {
              mergedMarksMap.set(key, localMark);
            }
          });

          currentState.assessments = Array.from(mergedMarksMap.values());
          counts.assessments = marksData.length;
        }

        // 5. Co-Curricular
        const { data: ccData, error: ccErr } = ccRes;
        if (!ccErr && ccData && ccData.length > 0) {
          const getCCKey = (c: any) => `${c.school_id}_${c.academic_year}_${c.student_id}`;
          const ccMap = new Map<string, any>();
          ccData.forEach((c: any) => ccMap.set(getCCKey(c), c));
          (currentState.coCurricular || []).forEach((c: any) => {
            const k = getCCKey(c);
            if (!ccMap.has(k)) ccMap.set(k, c);
          });
          currentState.coCurricular = Array.from(ccMap.values());
          counts.coCurricular = ccData.length;
        }

        // 6. Former Students
        const { data: fsData, error: fsErr } = fsRes;
        if (!fsErr && fsData && fsData.length > 0) {
          const existingIds = new Set(fsData.map((f: any) => f.id));
          const kept = currentState.formerStudents.filter((f) => !existingIds.has(f.id));
          currentState.formerStudents = [...fsData, ...kept];
          counts.formerStudents = fsData.length;
        }

        // 7. Transfer Certificates
        const { data: tcData, error: tcErr } = tcRes;
        if (!tcErr && tcData && tcData.length > 0) {
          const existingIds = new Set(tcData.map((t: any) => t.id));
          const kept = (currentState.transferCertificates || []).filter((t) => !existingIds.has(t.id));
          currentState.transferCertificates = [...tcData, ...kept];
          counts.transferCertificates = tcData.length;
        }

        // 8. Study Certificates
        const { data: studyData, error: stcErr } = studyRes;
        if (!stcErr && studyData && studyData.length > 0) {
          const existingIds = new Set(studyData.map((s: any) => s.id));
          const kept = (currentState.studyCertificates || []).filter((s) => !existingIds.has(s.id));
          currentState.studyCertificates = [...studyData, ...kept];
          counts.studyCertificates = studyData.length;
        }

        // 9. Calendar Events
        const { data: calData, error: calErr } = calRes;
        if (!calErr && calData && calData.length > 0) {
          const existingIds = new Set(calData.map((c: any) => c.id));
          const kept = (currentState.calendarEvents || []).filter((c) => !existingIds.has(c.id));
          currentState.calendarEvents = [...calData, ...kept];
          counts.calendarEvents = calData.length;
        }

        // 10. Student Audit Logs
        const { data: logData, error: logErr } = logRes;
        if (!logErr && logData && logData.length > 0) {
          const existingIds = new Set(logData.map((l: any) => l.id));
          const kept = (currentState.studentAuditLogs || []).filter((l) => !existingIds.has(l.id));
          currentState.studentAuditLogs = [...logData, ...kept];
          counts.studentAuditLogs = logData.length;
        }

        // 11. Achievements
        const { data: achData, error: achErr } = achRes;
        if (!achErr && achData && achData.length > 0) {
          const existingIds = new Set(achData.map((a: any) => a.id));
          const kept = (currentState.achievements || []).filter((a) => !existingIds.has(a.id));
          currentState.achievements = [...achData, ...kept];
          counts.achievements = achData.length;
        }

        return currentState;
      });

      this.syncState = 'SYNCED_CLOUD';
      this.lastSyncTime = new Date().toISOString();
      if (typeof window !== 'undefined') {
        localStorage.setItem('last_sync_timestamp', this.lastSyncTime);
      }
      this.notify();

        return {
          success: true,
          message: 'Successfully pulled and hydrated cloud records into local database!',
          counts,
        };
      } catch (err: any) {
        return {
          success: false,
          message: `Failed to pull from cloud: ${err?.message || 'Check network / schema'}`,
          counts,
        };
      } finally {
        this.activePullPromise = null;
      }
    };

    if (!requestedTables) {
      this.activePullPromise = runPull();
      return this.activePullPromise;
    }
    return runPull();
  }
}

async function fetchAllCloudStudents(
  client: any,
  schoolId?: string | null
): Promise<{ data: any[] | null; error: any }> {
  const allRows: any[] = [];
  const pageSize = 1000;
  let from = 0;

  while (true) {
    let query = client.from('students').select('*');
    if (schoolId) {
      query = query.eq('school_id', schoolId);
    }
    const { data, error } = await query.range(from, from + pageSize - 1);

    if (error) return { data: null, error };
    if (!data || data.length === 0) break;

    allRows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return { data: allRows, error: null };
}

async function upsertStudentsResilient(
  client: any,
  rawRows: any[]
): Promise<{ syncedIds: Set<string>; errors: string[] }> {
  const syncedIds = new Set<string>();
  const errors: string[] = [];

  // Deduplicate within batch by id and by unique (school_id, admission_no, academic_year)
  const dedupedById = new Map<string, any>();
  const seenAdmissionKeys = new Set<string>();

  for (const row of rawRows) {
    if (!row || !row.id) continue;
    const admKey = `${row.school_id}__${String(row.admission_no || '').trim().toUpperCase()}__${row.academic_year}`;
    if (seenAdmissionKeys.has(admKey)) {
      // Remove earlier duplicate entry with same admission key so Postgres batch upsert never self-conflicts
      for (const [k, v] of dedupedById.entries()) {
        const existingKey = `${v.school_id}__${String(v.admission_no || '').trim().toUpperCase()}__${v.academic_year}`;
        if (existingKey === admKey) dedupedById.delete(k);
      }
    }
    seenAdmissionKeys.add(admKey);
    dedupedById.set(row.id, row);
  }

  const dedupedRows = Array.from(dedupedById.values());
  const chunks: any[][] = [];
  for (let i = 0; i < dedupedRows.length; i += 50) {
    chunks.push(dedupedRows.slice(i, i + 50));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      const { error } = await client.from('students').upsert(chunk, { onConflict: 'id' });
      if (!error) {
        chunk.forEach((r) => syncedIds.add(r.id));
        return;
      }

      // Fallback row-by-row for just this chunk so one bad row never drops the other 49+
      for (const row of chunk) {
        const { error: rowErr } = await client.from('students').upsert(row, { onConflict: 'id' });
        if (!rowErr) {
          syncedIds.add(row.id);
          continue;
        }

        if (
          rowErr.code === '23505' ||
          String(rowErr.message || '').includes('unique_school_admission')
        ) {
          const { id: _ignoredId, ...fieldsWithoutId } = row;
          const { error: updErr } = await client
            .from('students')
            .update(fieldsWithoutId)
            .eq('school_id', row.school_id)
            .eq('admission_no', row.admission_no)
            .eq('academic_year', row.academic_year);

          if (!updErr) {
            syncedIds.add(row.id);
            continue;
          }
          errors.push(`student ${row.name || row.admission_no}: ${updErr.message}`);
        } else {
          errors.push(`student ${row.name || row.admission_no}: ${rowErr.message}`);
        }
      }
    })
  );

  return { syncedIds, errors };
}

async function upsertAssessmentMarksResilient(
  client: any,
  marks: any[]
): Promise<{ syncedKeys: Set<string>; errors: string[] }> {
  const syncedKeys = new Set<string>();
  const errors: string[] = [];
  const getKey = (m: any) =>
    `${m.school_id}_${m.academic_year}_${m.student_id}_${m.subject_name}_${m.assessment_type}`;

  const chunks: any[][] = [];
  for (let i = 0; i < marks.length; i += 50) {
    chunks.push(marks.slice(i, i + 50));
  }

  for (const chunk of chunks) {
    const { error } = await client.from('assessment_records').upsert(chunk, {
      onConflict: 'school_id,academic_year,student_id,subject_name,assessment_type',
    });
    if (!error) {
      chunk.forEach((m) => syncedKeys.add(getKey(m)));
      continue;
    }

    // If composite unique constraint doesn't exist in Postgres (42P10) or batch fails, match existing IDs and upsert by id
    const schoolIds = Array.from(new Set(chunk.map((m) => m.school_id).filter(Boolean)));
    const cloudIdByKey = new Map<string, string>();
    if (schoolIds.length > 0) {
      try {
        const { data: existingRows } = await client
          .from('assessment_records')
          .select('id, school_id, academic_year, student_id, subject_name, assessment_type')
          .in('school_id', schoolIds);
        (existingRows || []).forEach((r: any) => {
          cloudIdByKey.set(getKey(r), r.id);
        });
      } catch {}
    }

    for (const m of chunk) {
      const k = getKey(m);
      const matchedId = cloudIdByKey.get(k);
      const rowToSave = matchedId ? { ...m, id: matchedId } : m;
      const { error: rowErr } = await client.from('assessment_records').upsert(rowToSave, {
        onConflict: 'id',
      });
      if (!rowErr) {
        syncedKeys.add(k);
      } else {
        errors.push(`marks: ${rowErr.message}`);
      }
    }
  }

  return { syncedKeys, errors };
}

async function upsertCoCurricularResilient(
  client: any,
  records: any[]
): Promise<{ syncedKeys: Set<string>; errors: string[] }> {
  const syncedKeys = new Set<string>();
  const errors: string[] = [];
  const getKey = (c: any) => `${c.school_id}_${c.academic_year}_${c.student_id}`;

  const { error } = await client.from('co_curricular_grades').upsert(records, {
    onConflict: 'school_id,academic_year,student_id',
  });
  if (!error) {
    records.forEach((c) => syncedKeys.add(getKey(c)));
    return { syncedKeys, errors };
  }

  const schoolIds = Array.from(new Set(records.map((r) => r.school_id).filter(Boolean)));
  const cloudIdByKey = new Map<string, string>();
  if (schoolIds.length > 0) {
    try {
      const { data: existingRows } = await client
        .from('co_curricular_grades')
        .select('id, school_id, academic_year, student_id')
        .in('school_id', schoolIds);
      (existingRows || []).forEach((r: any) => {
        cloudIdByKey.set(getKey(r), r.id);
      });
    } catch {}
  }

  for (const r of records) {
    const k = getKey(r);
    const matchedId = cloudIdByKey.get(k);
    const rowToSave = matchedId ? { ...r, id: matchedId } : r;
    const { error: rowErr } = await client.from('co_curricular_grades').upsert(rowToSave, {
      onConflict: 'id',
    });
    if (!rowErr) {
      syncedKeys.add(k);
    } else {
      errors.push(`cocurricular: ${rowErr.message}`);
    }
  }

  return { syncedKeys, errors };
}

function clampVarchar(val: unknown, maxLen: number): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function clampNullableVarchar(val: unknown, maxLen: number): string | null {
  const str = String(val ?? '').trim();
  return str ? str.slice(0, maxLen) : null;
}

function getSupabaseTableName(entity: string): string {
  switch (entity) {
    case 'students':
      return 'students';
    case 'marks':
      return 'assessment_records';
    case 'cocurricular':
      return 'co_curricular_grades';
    case 'calendar':
      return 'academic_calendar_events';
    case 'former_students':
      return 'former_students';
    case 'school':
      return 'schools';
    case 'achievements':
      return 'school_achievements';
    case 'faculty':
      return 'users';
    case 'tc':
      return 'transfer_certificates';
    case 'study_cert':
      return 'study_certificates';
    default:
      return entity;
  }
}

function formatForSupabase(tableName: string, data: any): any {
  if (!data) return data;

  if (tableName === 'users') {
    return {
      id: data.id,
      school_id: data.school_id || null,
      role: data.role,
      name: data.name,
      name_kannada: data.name_kannada || null,
      phone: data.phone,
      email: data.email || null,
      designation: data.designation || 'Teacher',
      status: data.status,
      activation_token: data.activation_token || null,
      token_expiry: data.token_expiry || null,
    };
  }

  if (tableName === 'students') {
    const safeDob = parseExcelDobDDMMYYYY(data.dob)?.isoDate || '2010-01-01';
    const safeAdmNo = clampVarchar(data.admission_no, 50) || `ADM/${data.academic_year || '2026-27'}/${String(data.id || '').slice(-6)}`;
    const safeClass = Number(data.class_number);
    return {
      id: clampVarchar(data.id, 100),
      school_id: clampVarchar(data.school_id, 100),
      academic_year: clampVarchar(data.academic_year || '2026-27', 20),
      admission_no: safeAdmNo,
      sats_no: clampVarchar(data.sats_no || '', 50),
      pen_no: clampNullableVarchar(data.pen_no, 50),
      apaar_id: clampNullableVarchar(data.apaar_id, 50),
      aadhaar_no: clampNullableVarchar(data.aadhaar_no, 20),
      name: clampVarchar(data.name || 'Student', 150),
      name_kannada: clampNullableVarchar(data.name_kannada, 150),
      gender: clampVarchar(data.gender || 'BOY', 10),
      dob: safeDob,
      religion: clampVarchar(data.religion || 'Hindu', 50),
      category: clampVarchar(data.category || 'OBC', 20),
      caste: clampNullableVarchar(data.caste, 100),
      caste_kannada: clampNullableVarchar(data.caste_kannada, 100),
      father_name: clampNullableVarchar(data.father_name, 150),
      father_name_kannada: clampNullableVarchar(data.father_name_kannada, 150),
      mother_name: clampNullableVarchar(data.mother_name, 150),
      mother_name_kannada: clampNullableVarchar(data.mother_name_kannada, 150),
      cwsn: Boolean(data.cwsn),
      mobile: clampNullableVarchar(data.mobile, 20),
      class_number: Number.isFinite(safeClass) && safeClass >= 1 ? safeClass : 8,
      section: clampVarchar(data.section || 'A', 10),
      place_of_birth: clampNullableVarchar(data.place_of_birth, 100),
      taluk: clampNullableVarchar(data.taluk, 100),
      district: clampNullableVarchar(data.district, 100),
      state: clampVarchar(data.state || 'Karnataka', 100),
      nationality: clampVarchar(data.nationality || 'Indian', 50),
      medium: clampVarchar(data.medium || data.medium_of_instruction || 'Kannada', 50),
      status: clampVarchar(data.status || 'ACTIVE', 20),
    };
  }

  if (tableName === 'assessment_records') {
    return {
      id: clampVarchar(data.id, 100),
      school_id: clampVarchar(data.school_id, 100),
      student_id: clampVarchar(data.student_id, 100),
      academic_year: clampVarchar(data.academic_year || '2026-27', 20),
      class_number: Number(data.class_number) || 1,
      section: clampVarchar(data.section || 'A', 10),
      subject_name: clampVarchar(data.subject_name, 100),
      assessment_type: clampVarchar(data.assessment_type || data.assessment_code, 20),
      total_marks: Number(data.total_marks ?? data.marks_obtained ?? 0),
      max_marks: Number(data.max_marks ?? 50),
      grade: clampVarchar(data.grade || 'B', 5),
      attendance_count: Number(data.attendance_count || 0),
      updated_by: clampVarchar(data.updated_by || data.entered_by || 'Faculty', 150),
      updated_at: data.updated_at || new Date().toISOString(),
    };
  }

  if (tableName === 'co_curricular_grades') {
    return {
      id: clampVarchar(data.id, 100),
      school_id: clampVarchar(data.school_id, 100),
      student_id: clampVarchar(data.student_id, 100),
      academic_year: clampVarchar(data.academic_year || '2026-27', 20),
      class_number: Number(data.class_number) || 1,
      daihika_arogya: clampVarchar(data.daihika_arogya || 'A', 5),
      moulya: clampVarchar(data.moulya || 'A', 5),
      kaaryanubhava: clampVarchar(data.kaaryanubhava || 'A', 5),
      kala: clampVarchar(data.kala || 'A', 5),
      updated_by: clampNullableVarchar(data.updated_by || 'Faculty', 150),
      updated_at: data.updated_at || new Date().toISOString(),
    };
  }

  return data;
}

export const syncEngine = new SyncEngine();
