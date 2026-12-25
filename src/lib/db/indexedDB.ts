import {
  School,
  User,
  Student,
  AssessmentRecord,
  CoCurricularGradeRecord,
  AcademicCalendarEvent,
  SchoolAchievement,
  ConstructionWork,
  SDMCMeeting,
  SchoolGalleryItem,
  FacultyAssignment,
  TransferCertificate,
  StudyCertificate,
  FormerStudent,
  StudentAuditLog,
  StudentPromotionRecord,
  SyncOperation,
} from '../types';
import {
  DEMO_ACHIEVEMENTS,
  DEMO_ASSESSMENTS,
  DEMO_CALENDAR_EVENTS,
  DEMO_CO_CURRICULAR,
  DEMO_CONSTRUCTION_WORKS,
  DEMO_FACULTY_ASSIGNMENTS,
  DEMO_GALLERY,
  DEMO_SDMC_MEETINGS,
  DEMO_SCHOOLS,
  DEMO_STUDENTS,
  DEMO_USERS,
} from './demoSeedData';
import {
  INITIAL_SCHOOLS,
  INITIAL_USERS,
  INITIAL_FACULTY_ASSIGNMENTS,
  INITIAL_STUDENTS,
  INITIAL_ASSESSMENT_RECORDS,
  INITIAL_CO_CURRICULAR,
  INITIAL_CALENDAR_EVENTS,
  INITIAL_ACHIEVEMENTS,
  INITIAL_CONSTRUCTION_WORKS,
  INITIAL_SDMC_MEETINGS,
  INITIAL_GALLERY,
  INITIAL_FORMER_STUDENTS,
} from './initialData';
import {
  TEST_TRANSFER_CERTIFICATES,
  TEST_STUDY_CERTIFICATES,
  TEST_STUDENT_AUDIT_LOGS,
  TEST_PROMOTION_RECORDS,
} from './testSeedData';

const DB_NAME = 'Karnataka_CCE_ERP_DB';
const DB_VERSION = 2;

export interface ERPStorageState {
  schools: School[];
  users: User[];
  facultyAssignments: FacultyAssignment[];
  students: Student[];
  studentAuditLogs: StudentAuditLog[];
  studentPromotions: StudentPromotionRecord[];
  assessments: AssessmentRecord[];
  coCurricular: CoCurricularGradeRecord[];
  calendarEvents: AcademicCalendarEvent[];
  achievements: SchoolAchievement[];
  constructionWorks: ConstructionWork[];
  sdmcMeetings: SDMCMeeting[];
  gallery: SchoolGalleryItem[];
  transferCertificates: TransferCertificate[];
  studyCertificates: StudyCertificate[];
  formerStudents: FormerStudent[];
  syncQueue: SyncOperation[];
}

const LOCAL_STORAGE_KEY = 'karnataka_cce_erp_store_v2';
const DELETED_IDS_STORAGE_KEY = 'karnataka_cce_erp_deleted_ids_v1';

export function getDeletedRecordIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(DELETED_IDS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

export function markRecordDeleted(id: string): void {
  if (typeof window === 'undefined' || !id) return;
  try {
    const ids = getDeletedRecordIds();
    ids.add(id);
    localStorage.setItem(DELETED_IDS_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // ignore storage quota errors
  }
}

function isMeaningfulStudentKey(val?: string | null): boolean {
  const s = String(val ?? '').trim().toUpperCase();
  return Boolean(s) && !['0', '-', '--', 'NA', 'N/A', 'NIL', 'NONE', 'NULL'].includes(s);
}

/**
 * Deduplicates students within a school & academic year while keeping a single deterministic record.
 * When `preferFirst` is true (e.g. cloud records prepended first), earlier items win ties.
 */
export function deduplicateStudents<T extends Partial<Student>>(
  students: T[],
  preferFirst: boolean = false
): T[] {
  const result: T[] = [];
  const keyToIndex = new Map<string, number>();

  for (const st of students) {
    if (!st) continue;
    const school = String(st.school_id || '').trim();
    const year = String(st.academic_year || '').trim();
    const adm = String(st.admission_no || '').trim().toUpperCase();
    const sats = String(st.sats_no || '').trim().toUpperCase();
    const name = String(st.name || '').trim().toUpperCase();
    const dob = String(st.dob || '').trim();

    const keys: string[] = [];
    if (st.id) keys.push(`id:${st.id}`);
    if (isMeaningfulStudentKey(adm)) keys.push(`adm:${school}|${year}|${adm}`);
    if (isMeaningfulStudentKey(sats)) keys.push(`sats:${school}|${year}|${sats}`);
    if (name && dob) keys.push(`nd:${school}|${year}|${name}|${dob}`);

    let matchedIdx = -1;
    for (const k of keys) {
      const idx = keyToIndex.get(k);
      if (idx !== undefined) {
        matchedIdx = idx;
        break;
      }
    }

    if (matchedIdx === -1) {
      const newIdx = result.length;
      result.push(st);
      keys.forEach((k) => keyToIndex.set(k, newIdx));
    } else if (!preferFirst) {
      const existing = result[matchedIdx];
      const tsNew = new Date(st.updated_at || st.created_at || 0).getTime() || 0;
      const tsOld = new Date(existing.updated_at || existing.created_at || 0).getTime() || 0;
      const idNew = String(st.id || '');
      const idOld = String(existing.id || '');
      if (tsNew > tsOld || (tsNew === tsOld && idNew > idOld)) {
        result[matchedIdx] = st;
      }
      keys.forEach((k) => keyToIndex.set(k, matchedIdx));
    } else {
      keys.forEach((k) => keyToIndex.set(k, matchedIdx));
    }
  }

  return result;
}

/**
 * Deduplicates users by exact ID and normalized (school_id, role, name, phone) identity.
 */
export function deduplicateUsers<T extends Partial<User>>(
  users: T[],
  preferFirst: boolean = false
): T[] {
  const result: T[] = [];
  const keyToIndex = new Map<string, number>();

  for (const u of users) {
    if (!u) continue;
    const school = String(u.school_id || '').trim();
    const role = String(u.role || '').trim().toUpperCase();
    const name = String(u.name || '').trim().toUpperCase().replace(/\s+/g, ' ');
    const phone = String(u.phone || '').replace(/\D/g, '').slice(-10);

    const keys: string[] = [];
    if (u.id) keys.push(`id:${u.id}`);
    if (school && role && name && phone.length >= 10) {
      keys.push(`srnp:${school}|${role}|${name}|${phone}`);
    }

    let matchedIdx = -1;
    for (const k of keys) {
      const idx = keyToIndex.get(k);
      if (idx !== undefined) {
        matchedIdx = idx;
        break;
      }
    }

    if (matchedIdx === -1) {
      const newIdx = result.length;
      result.push(u);
      keys.forEach((k) => keyToIndex.set(k, newIdx));
    } else if (!preferFirst) {
      const existing = result[matchedIdx];
      const tsNew = new Date(u.updated_at || u.created_at || 0).getTime() || 0;
      const tsOld = new Date(existing.updated_at || existing.created_at || 0).getTime() || 0;
      const idNew = String(u.id || '');
      const idOld = String(existing.id || '');
      if (tsNew > tsOld || (tsNew === tsOld && idNew > idOld)) {
        result[matchedIdx] = u;
      }
      keys.forEach((k) => keyToIndex.set(k, matchedIdx));
    } else {
      keys.forEach((k) => keyToIndex.set(k, matchedIdx));
    }
  }

  return result;
}

export function getInitialState(): ERPStorageState {
  // Combine official Karnataka schools & users with full test suite data
  const removedUdiseSet = new Set([
    '29284628250', '29668133974',
    '29210204509', '29220302105',
    '29260100102', '29200401201',
    '29979387515', '29426477151',
  ]);
  const schoolMap = new Map<string, School>();
  INITIAL_SCHOOLS.filter((s) => !removedUdiseSet.has(s.udise)).forEach((s) => schoolMap.set(s.id, s));

  const userMap = new Map<string, User>();
  INITIAL_USERS.forEach((u) => userMap.set(u.id, u));

  const studentMap = new Map<string, Student>();
  INITIAL_STUDENTS.forEach((st) => studentMap.set(st.id, st));

  const assignmentMap = new Map<string, FacultyAssignment>();
  [...INITIAL_FACULTY_ASSIGNMENTS, ...DEMO_FACULTY_ASSIGNMENTS].forEach((fa) => assignmentMap.set(fa.id, fa));

  const assessmentMap = new Map<string, AssessmentRecord>();
  [...INITIAL_ASSESSMENT_RECORDS, ...DEMO_ASSESSMENTS].forEach((a) => assessmentMap.set(a.id, a));

  const coCurricularMap = new Map<string, CoCurricularGradeRecord>();
  [...INITIAL_CO_CURRICULAR, ...DEMO_CO_CURRICULAR].forEach((c) => coCurricularMap.set(c.id, c));

  const calendarMap = new Map<string, AcademicCalendarEvent>();
  [...INITIAL_CALENDAR_EVENTS, ...DEMO_CALENDAR_EVENTS].forEach((e) => calendarMap.set(e.id, e));

  const achievementMap = new Map<string, SchoolAchievement>();
  [...INITIAL_ACHIEVEMENTS, ...DEMO_ACHIEVEMENTS].forEach((a) => achievementMap.set(a.id, a));

  const constructionMap = new Map<string, ConstructionWork>();
  [...INITIAL_CONSTRUCTION_WORKS, ...DEMO_CONSTRUCTION_WORKS].forEach((w) => constructionMap.set(w.id, w));

  const sdmcMap = new Map<string, SDMCMeeting>();
  [...INITIAL_SDMC_MEETINGS, ...DEMO_SDMC_MEETINGS].forEach((m) => sdmcMap.set(m.id, m));

  const galleryMap = new Map<string, SchoolGalleryItem>();
  [...INITIAL_GALLERY, ...DEMO_GALLERY].forEach((g) => galleryMap.set(g.id, g));

  const formerMap = new Map<string, FormerStudent>();
  [...INITIAL_FORMER_STUDENTS].forEach((f) => formerMap.set(f.id, f));

  return {
    schools: Array.from(schoolMap.values()),
    users: Array.from(userMap.values()),
    facultyAssignments: Array.from(assignmentMap.values()),
    students: Array.from(studentMap.values()),
    studentAuditLogs: [...TEST_STUDENT_AUDIT_LOGS],
    studentPromotions: [...TEST_PROMOTION_RECORDS],
    assessments: Array.from(assessmentMap.values()),
    coCurricular: Array.from(coCurricularMap.values()),
    calendarEvents: Array.from(calendarMap.values()),
    achievements: Array.from(achievementMap.values()),
    constructionWorks: Array.from(constructionMap.values()),
    sdmcMeetings: Array.from(sdmcMap.values()),
    gallery: Array.from(galleryMap.values()),
    transferCertificates: [...TEST_TRANSFER_CERTIFICATES],
    studyCertificates: [...TEST_STUDY_CERTIFICATES],
    formerStudents: Array.from(formerMap.values()),
    syncQueue: [],
  };
}

class ERPLocalDB {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private loadPromise: Promise<ERPStorageState> | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private state: ERPStorageState | null = null;
  private listeners: ((state: ERPStorageState) => void)[] = [];
  private broadcastChannel: BroadcastChannel | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      this.initDB();
      if ('BroadcastChannel' in window) {
        try {
          this.broadcastChannel = new BroadcastChannel('vidyalaya_db_sync_channel');
          this.broadcastChannel.onmessage = async (event) => {
            if (event.data?.type === 'STATE_UPDATED') {
              // Pass the payload directly if present, or reload
              if (event.data?.state) {
                this.state = event.data.state;
                this.notifyListeners(this.state!);
              } else {
                this.state = null;
                const fresh = await this.loadState();
                this.notifyListeners(fresh);
              }
            }
          };
        } catch {
          // BroadcastChannel unsupported or blocked
        }
      }

      // Universal cross-tab fallback for all OSs and browsers
      window.addEventListener('storage', async (event) => {
        if (event.key === LOCAL_STORAGE_KEY && event.newValue) {
          try {
            const fresh = JSON.parse(event.newValue);
            this.state = fresh;
            this.notifyListeners(fresh);
          } catch {
            this.state = null;
            const fresh = await this.loadState();
            this.notifyListeners(fresh);
          }
        }
      });
    }
  }

  private initDB(): Promise<IDBDatabase | null> {
    if (!this.dbPromise && typeof window !== 'undefined' && 'indexedDB' in window) {
      this.dbPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (db: IDBDatabase | null) => {
          if (!settled) {
            settled = true;
            resolve(db);
          }
        };
        const timer = setTimeout(() => finish(null), 1500);
        try {
          const request = window.indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = (e: any) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('app_data')) {
              db.createObjectStore('app_data', { keyPath: 'key' });
            }
          };
          request.onsuccess = () => {
            clearTimeout(timer);
            finish(request.result);
          };
          request.onerror = () => {
            clearTimeout(timer);
            console.warn('IndexedDB open error, falling back to localStorage');
            finish(null);
          };
          request.onblocked = () => {
            clearTimeout(timer);
            console.warn('IndexedDB open blocked, falling back to localStorage');
            finish(null);
          };
        } catch {
          clearTimeout(timer);
          finish(null);
        }
      });
    }
    return this.dbPromise || Promise.resolve(null);
  }

  public async loadState(): Promise<ERPStorageState> {
    if (this.state) return this.state;

    if (typeof window === 'undefined') {
      return getInitialState();
    }

    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = (async () => {
      try {
        const db = await this.initDB();
        if (db) {
          const idbState = await new Promise<ERPStorageState | null>((resolve) => {
            let settled = false;
            const finish = (val: ERPStorageState | null) => {
              if (!settled) {
                settled = true;
                resolve(val);
              }
            };
            const timer = setTimeout(() => finish(null), 1500);
            try {
              const tx = db.transaction('app_data', 'readonly');
              const store = tx.objectStore('app_data');
              const req = store.get('root_state');
              req.onsuccess = () => {
                clearTimeout(timer);
                finish(req.result ? req.result.data : null);
              };
              req.onerror = () => {
                clearTimeout(timer);
                finish(null);
              };
            } catch {
              clearTimeout(timer);
              finish(null);
            }
          });

        if (idbState) {
          // Merge newly available seed data (such as new students, schools, TCs) if missing
          const defaultSeed = getInitialState();
          const deletedIds = getDeletedRecordIds();
          let needsUpdate = false;

          // Remove demo & deleted schools if present
          const demoSchoolIds = new Set(['school-demo-ranebennur', 'school-demo-pending-bellary']);
          const removedUdises = new Set([
            '29284628250', '29668133974',
            '29210204509', '29220302105',
            '29260100102', '29200401201',
            '29979387515', '29426477151',
          ]);
          const nonDemoSchools = idbState.schools.filter((s) => !demoSchoolIds.has(s.id) && !removedUdises.has(s.udise));
          if (nonDemoSchools.length !== idbState.schools.length) {
            idbState.schools = nonDemoSchools;
            idbState.users = idbState.users.filter((u) => !u.school_id || !demoSchoolIds.has(u.school_id));
            idbState.students = idbState.students.filter((st) => !demoSchoolIds.has(st.school_id));
            needsUpdate = true;
          }

          // Merge missing schools
          defaultSeed.schools.forEach((s) => {
            if (!deletedIds.has(s.id) && !idbState.schools.some((existing) => existing.id === s.id)) {
              idbState.schools.push(s);
              needsUpdate = true;
            }
          });

          // Merge missing students and deduplicate local records
          defaultSeed.students.forEach((st) => {
            if (!deletedIds.has(st.id) && !idbState.students.some((existing) => existing.id === st.id)) {
              idbState.students.push(st);
              needsUpdate = true;
            }
          });
          const dedupedStudents = deduplicateStudents(idbState.students);
          if (dedupedStudents.length !== idbState.students.length) {
            const survivingStudentIds = new Set(dedupedStudents.map((s) => s.id));
            idbState.students = dedupedStudents;
            idbState.syncQueue = (idbState.syncQueue || []).filter(
              (op) =>
                op.entity_type !== 'students' ||
                op.operation_type === 'DELETE' ||
                survivingStudentIds.has(op.record_id)
            );
            needsUpdate = true;
          }

          // Remove stale/superseded admin rows so browsers don't re-upload old emails to Supabase
          const staleAdminIds = new Set([
            '84b54247-a8a6-4fd5-be0b-741b98081f1f',
            '78b1c9e4-ebf3-4d8d-a6b5-6abcd7d8b62f',
            'a0000000-0000-0000-0000-000000000001',
            '4e4a6134-8cb7-4db0-bd7e-b92835698507',
            '7b813a38-2c05-44bd-9de9-d5d39cab168c',
            'a320a97f-7358-4a87-93f9-1b3b3e274f33',
          ]);
          const filteredUsers = idbState.users.filter(
            (u) =>
              !staleAdminIds.has(u.id) &&
              !deletedIds.has(u.id) &&
              (u.role !== 'PLATFORM_ADMIN' || u.email?.toLowerCase() === 'shikshaka.sathi.cce@gmail.com')
          );
          if (filteredUsers.length !== idbState.users.length) {
            idbState.users = filteredUsers;
            needsUpdate = true;
          }

          // Merge missing users and update default platform admin email if outdated
          defaultSeed.users.forEach((u) => {
            if (deletedIds.has(u.id)) return;
            const existingIdx = idbState.users.findIndex((existing) => existing.id === u.id);
            if (existingIdx === -1) {
              idbState.users.push(u);
              needsUpdate = true;
            } else if (
              u.id === 'user-platform-admin' &&
              (idbState.users[existingIdx].email !== u.email ||
                idbState.users[existingIdx].name !== u.name ||
                idbState.users[existingIdx].name_kannada !== u.name_kannada)
            ) {
              idbState.users[existingIdx] = {
                ...idbState.users[existingIdx],
                name: u.name,
                name_kannada: u.name_kannada,
                email: u.email,
                role: 'PLATFORM_ADMIN',
                school_id: undefined,
              };
              needsUpdate = true;
            }
          });

          const dedupedUsers = deduplicateUsers(idbState.users);
          if (dedupedUsers.length !== idbState.users.length) {
            idbState.users = dedupedUsers;
            needsUpdate = true;
          }

          // Merge missing faculty assignments
          defaultSeed.facultyAssignments.forEach((fa) => {
            if (
              !deletedIds.has(fa.id) &&
              !deletedIds.has(fa.faculty_id) &&
              !idbState.facultyAssignments.some((existing) => existing.id === fa.id)
            ) {
              idbState.facultyAssignments.push(fa);
              needsUpdate = true;
            }
          });

          // Merge missing TCs & Study Certificates & Former Students
          if (!idbState.transferCertificates || idbState.transferCertificates.length === 0) {
            idbState.transferCertificates = [...defaultSeed.transferCertificates];
            needsUpdate = true;
          }
          if (!idbState.studyCertificates || idbState.studyCertificates.length === 0) {
            idbState.studyCertificates = [...defaultSeed.studyCertificates];
            needsUpdate = true;
          }
          if (!idbState.formerStudents || idbState.formerStudents.length === 0) {
            idbState.formerStudents = [...defaultSeed.formerStudents];
            needsUpdate = true;
          }
          if (!idbState.studentAuditLogs || idbState.studentAuditLogs.length === 0) {
            idbState.studentAuditLogs = [...defaultSeed.studentAuditLogs];
            needsUpdate = true;
          }
          if (!idbState.studentPromotions || idbState.studentPromotions.length === 0) {
            idbState.studentPromotions = [...defaultSeed.studentPromotions];
            needsUpdate = true;
          }

          this.state = idbState;
          if (needsUpdate) {
            await this.persistState(this.state);
          }
          return this.state;
        }
      }

      // Check localStorage fallback
      const ls = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (ls) {
        const parsed = JSON.parse(ls);
        if (Array.isArray(parsed.students)) {
          parsed.students = deduplicateStudents(parsed.students);
        }
        if (Array.isArray(parsed.users)) {
          parsed.users = deduplicateUsers(parsed.users);
        }
        this.state = parsed;
        await this.persistState(parsed);
        return this.state!;
      }
    } catch (err) {
      console.warn('Error reading local storage:', err);
    }

      // Default seed
      this.state = getInitialState();
      await this.persistState(this.state);
      return this.state;
    })();

    try {
      return await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  public async updateState(
    updater: (prev: ERPStorageState) => ERPStorageState,
    broadcast = true
  ): Promise<ERPStorageState> {
    const task = this.writeQueue.then(async () => {
      const current = await this.loadState();
      const next = updater(current);
      await this.persistState(next, broadcast);
      return next;
    });
    this.writeQueue = task.catch(() => {});
    return task;
  }

  public async persistState(newState: ERPStorageState, broadcast = true): Promise<void> {
    this.state = newState;
    if (typeof window === 'undefined') return;

    // Dual persistence: IndexedDB + localStorage backup
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(newState));
    } catch {
      // ignore storage quota errors for localStorage
    }

    try {
      const db = await this.initDB();
      if (db) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          const timer = setTimeout(finish, 1500);
          try {
            const tx = db.transaction('app_data', 'readwrite');
            const store = tx.objectStore('app_data');
            store.put({ key: 'root_state', data: newState });
            tx.oncomplete = () => {
              clearTimeout(timer);
              finish();
            };
            tx.onerror = () => {
              clearTimeout(timer);
              finish();
            };
            tx.onabort = () => {
              clearTimeout(timer);
              finish();
            };
          } catch {
            clearTimeout(timer);
            finish();
          }
        });
      }
    } catch (err) {
      console.warn('IndexedDB write error:', err);
    }

    if (broadcast) {
      try {
        this.broadcastChannel?.postMessage({ type: 'STATE_UPDATED', timestamp: Date.now(), state: newState });
      } catch {
        // Broadcast failed
      }
      this.notifyListeners(newState);
    }
  }

  public subscribe(cb: (state: ERPStorageState) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  private notifyListeners(state: ERPStorageState) {
    this.listeners.forEach((cb) => {
      try {
        cb(state);
      } catch (err) {
        console.error('Listener callback error:', err);
      }
    });
  }

  public async clearAll(): Promise<void> {
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(DELETED_IDS_STORAGE_KEY);
      } catch {}
    }
    this.state = getInitialState();
    await this.persistState(this.state);
  }
}

export const erpLocalDB = new ERPLocalDB();
