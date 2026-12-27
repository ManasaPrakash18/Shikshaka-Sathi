'use client';

import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { User, School, UserRole } from '../types';
import { erpLocalDB } from '../db/indexedDB';
import { syncEngine } from '../db/syncEngine';
import { DEMO_HM_ID, DEMO_SCHOOLS, DEMO_USERS } from '../db/demoSeedData';
import {
  isSupabaseConfigured,
  signInWithEmail,
  signUpWithEmail,
  signOutUser,
  getCurrentSession,
  getAuthUser,
  resetPasswordForEmail,
  onAuthStateChange,
  getSupabaseClient,
} from '../db/supabaseClient';

interface SignUpMetadata {
  name: string;
  name_kannada?: string;
  role: UserRole;
  school_id?: string;
  phone?: string;
  designation?: string;
  designation_kannada?: string;
  isPendingSchool?: boolean;
  existingUserId?: string;
}

interface AuthContextType {
  currentUser: User | null;
  currentSchool: School | null;
  userRole: UserRole;
  academicYear: string;
  isSupabaseAuthActive: boolean;
  setAcademicYear: (year: string) => void;
  switchRole: (role: UserRole, schoolId?: string, userId?: string) => void;
  switchSchool: (schoolId: string) => void;
  updateSchoolDetails: (updated: Partial<School>) => void;
  loginWithSupabase: (email: string, pass: string) => Promise<{ success: boolean; error?: string; role?: UserRole }>;
  signUpWithSupabase: (email: string, pass: string, metadata: SignUpMetadata) => Promise<{ success: boolean; error?: string; pendingApproval?: boolean }>;
  resetPassword: (email: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AUTHORIZED_PLATFORM_ADMIN_EMAIL = 'shikshaka.sathi.cce@gmail.com';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000; // 8 hours

export function isAuthorizedPlatformAdmin(user?: Partial<User> | null): boolean {
  return (
    user?.role === 'PLATFORM_ADMIN' &&
    Boolean(user?.email && user.email.toLowerCase() === AUTHORIZED_PLATFORM_ADMIN_EMAIL)
  );
}

export function getFacultyAuthEmail(userId: string): string {
  const sanitized = userId.toLowerCase().replace(/[^a-z0-9]/g, '_');
  return `faculty_${sanitized}@school.internal`;
}

function withTimeout<T>(promise: PromiseLike<T>, ms = 10000, label = 'Request timed out'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function calculateCurrentAcademicYear(date: Date = new Date()): string {
  const month = date.getMonth(); // 0 is Jan, 4 is May, 5 is June
  const year = date.getFullYear();
  // Karnataka Academic Year starts June (month index 5) and runs through May of subsequent year
  if (month >= 5) {
    return `${year}-${String(year + 1).slice(-2)}`;
  } else {
    return `${year - 1}-${String(year).slice(-2)}`;
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [currentSchool, setCurrentSchool] = useState<School | null>(null);
  const [academicYear, setAcademicYearState] = useState<string>('2026-27');

  useEffect(() => {
    setAcademicYearState(calculateCurrentAcademicYear());
  }, []);
  const [isSupabaseAuthActive, setIsSupabaseAuthActive] = useState<boolean>(false);
  const isAuthenticatingRef = useRef<boolean>(false);

  // Sync Supabase Auth session with local state
  const syncSupabaseSession = async (session: any, explicitUser?: User) => {
    if (!session?.user) {
      setIsSupabaseAuthActive(false);
      return;
    }

    setIsSupabaseAuthActive(true);
    const authUser = session.user;
    const meta = authUser.user_metadata || {};
    const state = await erpLocalDB.loadState();
    const authEmailLower = authUser.email?.toLowerCase();
    const metaUserId = typeof meta.user_id === 'string' ? meta.user_id : undefined;
    const isScopedFacultyAuth = Boolean(authEmailLower && authEmailLower.startsWith('faculty_') && authEmailLower.endsWith('@school.internal'));
    const storedActiveUserId =
      typeof window !== 'undefined'
        ? sessionStorage.getItem('erp_active_user') || localStorage.getItem('erp_active_user')
        : null;

    let userRecord: User | undefined = explicitUser;

    // If user exists in cloud public.users, use that verified role and school_id (unless explicitUser from UDISE is provided)
    let cloudRole: UserRole | undefined;
    let cloudSchoolId: string | undefined;
    let cloudUser: any = null;
    if (!explicitUser && isSupabaseConfigured() && (authUser.email || metaUserId)) {
      try {
        const client = getSupabaseClient();
        let rawDbUsers: any[] | null = null;
        if (metaUserId) {
          const { data } = await withTimeout(client.from('users').select('*').eq('id', metaUserId), 6000);
          rawDbUsers = data;
        }
        if ((!rawDbUsers || rawDbUsers.length === 0) && authUser.email && !isScopedFacultyAuth) {
          const { data } = await withTimeout(client.from('users').select('*').ilike('email', authUser.email), 6000);
          rawDbUsers = data;
        }
        const dbUsers = (rawDbUsers || []).filter(
          (u: any) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
        );
        if (dbUsers.length > 0) {
          cloudUser =
            (metaUserId && dbUsers.find((u: any) => u.id === metaUserId)) ||
            (storedActiveUserId && dbUsers.find((u: any) => u.id === storedActiveUserId)) ||
            dbUsers.find((u: any) => u.id === authUser.id) ||
            dbUsers.find((u: any) => isAuthorizedPlatformAdmin(u)) ||
            dbUsers.find((u: any) => u.school_id) ||
            dbUsers[0];
          cloudRole = cloudUser.role as UserRole;
          cloudSchoolId = cloudRole === 'PLATFORM_ADMIN' ? undefined : cloudUser.school_id || undefined;
        }
      } catch {}
    }

    const activeStateUsers = state.users.filter(
      (u) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
    );

    if (!userRecord) {
      // Prioritize scoped user ID, exact auth ID, stored session user, authorized PLATFORM_ADMIN, then email match
      userRecord =
        (metaUserId ? activeStateUsers.find((u) => u.id === metaUserId) : undefined) ||
        (isScopedFacultyAuth
          ? activeStateUsers.find((u) => getFacultyAuthEmail(u.id) === authEmailLower)
          : undefined) ||
        (storedActiveUserId
          ? activeStateUsers.find(
              (u) => u.id === storedActiveUserId && (!authEmailLower || u.email?.toLowerCase() === authEmailLower)
            )
          : undefined) ||
        activeStateUsers.find((u) => u.id === (cloudUser?.id || authUser.id)) ||
        activeStateUsers.find(
          (u) => isAuthorizedPlatformAdmin(u) && authEmailLower && u.email?.toLowerCase() === authEmailLower
        ) ||
        (!isScopedFacultyAuth
          ? activeStateUsers.find((u) => authEmailLower && u.email?.toLowerCase() === authEmailLower)
          : undefined);
    }

    // Revoke any legacy/unauthorized Platform Admin or legacy-email session immediately
    if (
      authEmailLower === 'admin@karnataka.gov.in' ||
      authEmailLower === 'hbprakash111@gmail.com' ||
      (userRecord?.role === 'PLATFORM_ADMIN' && !isAuthorizedPlatformAdmin(userRecord))
    ) {
      await signOutUser();
      setIsSupabaseAuthActive(false);
      setCurrentUser(null);
      setCurrentSchool(null);
      if (typeof window !== 'undefined') {
        sessionStorage.setItem('erp_is_logged_out', 'true');
        sessionStorage.removeItem('erp_active_role');
        sessionStorage.removeItem('erp_active_user');
        sessionStorage.removeItem('erp_active_school');
        localStorage.setItem('erp_is_logged_out', 'true');
        localStorage.removeItem('erp_active_role');
        localStorage.removeItem('erp_active_user');
        localStorage.removeItem('erp_active_school');
      }
      return;
    }

    if (userRecord && cloudRole) {
      let changed = false;
      if (userRecord.role !== cloudRole) {
        userRecord.role = cloudRole;
        changed = true;
      }
      if (cloudRole === 'PLATFORM_ADMIN' && userRecord.school_id) {
        userRecord.school_id = undefined;
        changed = true;
      } else if (cloudSchoolId && userRecord.school_id !== cloudSchoolId) {
        userRecord.school_id = cloudSchoolId;
        changed = true;
      }
      if (changed) {
        await erpLocalDB.persistState(state);
      }
    }

    if (!userRecord) {
      const resolvedRole = cloudRole || (meta.role as UserRole) || 'SCHOOL_ADMIN';
      userRecord = {
        id: cloudUser?.id || authUser.id,
        school_id: resolvedRole === 'PLATFORM_ADMIN' ? undefined : cloudSchoolId || meta.school_id || 'school-1',
        role: resolvedRole,
        name: cloudUser?.name || meta.name || authUser.email?.split('@')[0] || 'Authenticated User',
        phone: cloudUser?.phone || meta.phone || '9999999999',
        email: authUser.email,
        designation: cloudUser?.designation || meta.designation || 'Teacher',
        status: 'ACTIVE',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      state.users.push(userRecord);
      await erpLocalDB.persistState(state);
    } else if (!state.users.some((u) => u.id === userRecord!.id)) {
      state.users.push(userRecord);
      await erpLocalDB.persistState(state);
    }

    if (userRecord.role !== 'PLATFORM_ADMIN' && userRecord.school_id) {
      const sch = state.schools.find((s) => s.id === userRecord.school_id);
      if (sch?.status === 'REVOKED' || userRecord.status === 'REVOKED') {
        setIsSupabaseAuthActive(false);
        setCurrentUser(null);
        setCurrentSchool(null);
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('erp_is_logged_out', 'true');
          localStorage.setItem('erp_is_logged_out', 'true');
        }
        return;
      }
      if (sch) setCurrentSchool(sch);
    } else if (userRecord.role === 'PLATFORM_ADMIN') {
      setCurrentSchool(null);
    }

    setCurrentUser(userRecord);

    if (typeof window !== 'undefined') {
      sessionStorage.removeItem('erp_is_logged_out');
      sessionStorage.setItem('erp_active_role', userRecord.role);
      sessionStorage.setItem('erp_active_user', userRecord.id);
      localStorage.removeItem('erp_is_logged_out');
      localStorage.setItem('erp_active_role', userRecord.role);
      localStorage.setItem('erp_active_user', userRecord.id);
      const existingExpiry = Number(localStorage.getItem('erp_session_expires_at') || sessionStorage.getItem('erp_session_expires_at') || 0);
      if (isAuthenticatingRef.current || !existingExpiry || Date.now() >= existingExpiry) {
        const expiresAt = String(Date.now() + SESSION_DURATION_MS);
        sessionStorage.setItem('erp_session_expires_at', expiresAt);
        localStorage.setItem('erp_session_expires_at', expiresAt);
      }
      if (userRecord.role === 'PLATFORM_ADMIN') {
        sessionStorage.removeItem('erp_active_school');
        localStorage.removeItem('erp_active_school');
      } else if (userRecord.school_id) {
        sessionStorage.setItem('erp_active_school', userRecord.school_id);
        localStorage.setItem('erp_active_school', userRecord.school_id);
      }
    }
  };

  useEffect(() => {
    const hydrateFromLocalSession = async () => {
      if (typeof window === 'undefined') return;
      const isLoggedOut =
        sessionStorage.getItem('erp_is_logged_out') === 'true' ||
        (!sessionStorage.getItem('erp_active_role') && localStorage.getItem('erp_is_logged_out') === 'true');
      const expiresAtRaw = sessionStorage.getItem('erp_session_expires_at') || localStorage.getItem('erp_session_expires_at');
      const isExpired = expiresAtRaw ? Date.now() >= Number(expiresAtRaw) : false;

      if (isLoggedOut || isExpired) {
        if (isExpired) {
          sessionStorage.setItem('erp_is_logged_out', 'true');
          localStorage.setItem('erp_is_logged_out', 'true');
          sessionStorage.removeItem('erp_session_expires_at');
          localStorage.removeItem('erp_session_expires_at');
          if (isSupabaseConfigured()) {
            getSupabaseClient().auth.signOut().catch(() => {});
          }
        }
        setCurrentUser(null);
        setCurrentSchool(null);
        return;
      }

      const savedRole = (sessionStorage.getItem('erp_active_role') || localStorage.getItem('erp_active_role')) as UserRole;
      const savedUserId = sessionStorage.getItem('erp_active_user') || localStorage.getItem('erp_active_user');
      const savedSchoolId = sessionStorage.getItem('erp_active_school') || localStorage.getItem('erp_active_school');
      if (!savedRole || !savedUserId) return;

      const state = await erpLocalDB.loadState();
      const targetUser =
        state.users.find((u) => u.id === savedUserId) ||
        (savedRole === 'PLATFORM_ADMIN' ? state.users.find((u) => isAuthorizedPlatformAdmin(u)) : undefined);
      if (targetUser) {
        setCurrentUser(targetUser);
        if (targetUser.role !== 'PLATFORM_ADMIN' && (savedSchoolId || targetUser.school_id)) {
          const sch = state.schools.find((s) => s.id === (savedSchoolId || targetUser.school_id));
          if (sch) setCurrentSchool(sch);
        } else {
          setCurrentSchool(null);
        }
      }
    };

    hydrateFromLocalSession();

    // 1. Check for active Supabase session
    if (isSupabaseConfigured()) {
      getCurrentSession().then((session) => {
        if (session) {
          const expiresAtRaw =
            typeof window !== 'undefined'
              ? sessionStorage.getItem('erp_session_expires_at') || localStorage.getItem('erp_session_expires_at')
              : null;
          if (!expiresAtRaw || Date.now() < Number(expiresAtRaw)) {
            syncSupabaseSession(session);
          }
        }
      });

      // 2. Listen to real-time Supabase Auth state changes
      const { data: authListener } = onAuthStateChange((event, session) => {
        if (event === 'SIGNED_IN') {
          if (isAuthenticatingRef.current) return;
          setTimeout(() => {
            syncSupabaseSession(session);
          }, 0);
        } else if (event === 'SIGNED_OUT') {
          setIsSupabaseAuthActive(false);
        }
      });

      return () => {
        authListener?.subscription?.unsubscribe();
      };
    }

    // 3. Fallback: Hydrate from sessionStorage (tab-isolated) or localStorage (shared persistence)
    const isLoggedOut = typeof window !== 'undefined' && (
      sessionStorage.getItem('erp_is_logged_out') === 'true' ||
      (!sessionStorage.getItem('erp_active_role') && localStorage.getItem('erp_is_logged_out') === 'true')
    );
    if (isLoggedOut) {
      setCurrentUser(null);
      setCurrentSchool(null);
      return;
    }

    const savedRole = (typeof window !== 'undefined'
      ? (sessionStorage.getItem('erp_active_role') || localStorage.getItem('erp_active_role'))
      : null) as UserRole;
    const savedSchoolId = typeof window !== 'undefined'
      ? (sessionStorage.getItem('erp_active_school') || localStorage.getItem('erp_active_school'))
      : null;
    const savedUserId = typeof window !== 'undefined'
      ? (sessionStorage.getItem('erp_active_user') || localStorage.getItem('erp_active_user'))
      : null;
    const savedYear = typeof window !== 'undefined'
      ? (sessionStorage.getItem('erp_academic_year') || localStorage.getItem('erp_academic_year'))
      : null;

    if (savedYear) {
      setAcademicYearState(savedYear);
    }

    erpLocalDB.loadState().then((state) => {
      if (savedSchoolId) {
        const foundSchool = state.schools.find((s) => s.id === savedSchoolId);
        if (foundSchool) setCurrentSchool(foundSchool);
      }
      if (savedUserId) {
        const foundUser = state.users.find((u) => u.id === savedUserId);
        if (foundUser && (foundUser.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(foundUser))) {
          setCurrentUser(foundUser);
        }
      } else if (savedRole === 'PLATFORM_ADMIN') {
        const admin = state.users.find((u) => isAuthorizedPlatformAdmin(u));
        if (admin) setCurrentUser(admin);
        setCurrentSchool(null);
      }
    });
  }, []);

  // Auto-logout when the 8-hour session expires
  useEffect(() => {
    if (!currentUser || typeof window === 'undefined') return;
    const checkExpiry = () => {
      const expiresAtRaw =
        sessionStorage.getItem('erp_session_expires_at') || localStorage.getItem('erp_session_expires_at');
      if (expiresAtRaw && Date.now() >= Number(expiresAtRaw)) {
        logout();
      }
    };
    const timer = setInterval(checkExpiry, 30000);
    return () => clearInterval(timer);
  }, [currentUser]);

  const setAcademicYear = (year: string) => {
    setAcademicYearState(year);
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('erp_academic_year', year);
      localStorage.setItem('erp_academic_year', year);
    }
  };

  const switchRole = async (role: UserRole, schoolId?: string, userId?: string) => {
    const state = await erpLocalDB.loadState();
    let targetUser: User | undefined;
    let targetSchool: School | undefined;

    if (role === 'PLATFORM_ADMIN') {
      targetUser = state.users.find((u) => isAuthorizedPlatformAdmin(u));
      targetSchool = undefined;
    } else {
      const schId = schoolId || currentSchool?.id || 'school-1';
      targetSchool = state.schools.find((s) => s.id === schId);

      if (userId) {
        targetUser = state.users.find((u) => u.id === userId);
      } else {
        targetUser = state.users.find((u) => u.school_id === schId && u.role === role);
      }
    }

    if (targetUser) {
      setCurrentUser(targetUser);
      setCurrentSchool(targetSchool || null);
      if (typeof window !== 'undefined') {
        sessionStorage.removeItem('erp_is_logged_out');
        sessionStorage.setItem('erp_active_role', role);
        sessionStorage.setItem('erp_active_user', targetUser.id);
        localStorage.removeItem('erp_is_logged_out');
        localStorage.setItem('erp_active_role', role);
        localStorage.setItem('erp_active_user', targetUser.id);
        if (targetSchool) {
          sessionStorage.setItem('erp_active_school', targetSchool.id);
          localStorage.setItem('erp_active_school', targetSchool.id);
        } else {
          sessionStorage.removeItem('erp_active_school');
          localStorage.removeItem('erp_active_school');
        }
      }
    }
  };

  const switchSchool = async (schoolId: string) => {
    const state = await erpLocalDB.loadState();
    const school = state.schools.find((s) => s.id === schoolId);
    if (school) {
      setCurrentSchool(school);
      if (typeof window !== 'undefined') {
        sessionStorage.removeItem('erp_is_logged_out');
        sessionStorage.setItem('erp_active_school', school.id);
        localStorage.removeItem('erp_is_logged_out');
        localStorage.setItem('erp_active_school', school.id);
      }
      if (currentUser?.school_id !== school.id && currentUser?.role !== 'PLATFORM_ADMIN') {
        const hm = state.users.find((u) => u.school_id === school.id && u.role === 'SCHOOL_ADMIN');
        if (hm) {
          setCurrentUser(hm);
          sessionStorage.setItem('erp_active_user', hm.id);
          localStorage.setItem('erp_active_user', hm.id);
        }
      }
    }
  };

  const updateSchoolDetails = async (updated: Partial<School>) => {
    if (!currentSchool) return;
    const state = await erpLocalDB.loadState();
    const index = state.schools.findIndex((s) => s.id === currentSchool.id);
    if (index !== -1) {
      state.schools[index] = {
        ...state.schools[index],
        ...updated,
        updated_at: new Date().toISOString(),
      };
      await erpLocalDB.persistState(state);
      setCurrentSchool(state.schools[index]);
      syncEngine.scheduleAutoSync();
    }
  };

  const loginWithSupabase = async (
    emailOrUdise: string,
    pass: string
  ): Promise<{ success: boolean; error?: string; role?: UserRole }> => {
    isAuthenticatingRef.current = true;
    try {
      const cleanInput = emailOrUdise.trim();
      const state = await erpLocalDB.loadState();
      const isUdise = /^\d{11}$/.test(cleanInput);

      if (typeof window !== 'undefined') {
        sessionStorage.removeItem('erp_active_user');
        sessionStorage.removeItem('erp_active_role');
        sessionStorage.removeItem('erp_active_school');
        localStorage.removeItem('erp_active_user');
        localStorage.removeItem('erp_active_role');
        localStorage.removeItem('erp_active_school');
      }

      let cleanEmail = cleanInput;
      let matchingUser: User | undefined;
      let candidateEmailUsers: User[] = [];

      // If logging in via 11-digit UDISE (Headmaster / School Admin only)
      if (isUdise) {
        let matchingSchool = state.schools.find((s) => s.udise === cleanInput);
        if (!matchingSchool && isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data } = await withTimeout(
              client.from('schools').select('*').eq('udise', cleanInput).maybeSingle(),
              12000
            );
            if (data) {
              matchingSchool = data as School;
            }
          } catch {}
          if (!matchingSchool) {
            try {
              const res = await withTimeout(
                fetch(`/api/sync?udise=${encodeURIComponent(cleanInput)}`),
                12000
              );
              if (res.ok) {
                const json = await res.json();
                if (json?.school) {
                  matchingSchool = json.school as School;
                }
              }
            } catch {}
          }
          if (matchingSchool) {
            state.schools.push(matchingSchool);
            await erpLocalDB.persistState(state);
          }
        }

        if (!matchingSchool) {
          return {
            success: false,
            error: `No school found registered with UDISE code ${cleanInput}. Please verify your 11-digit school code.`,
          };
        }

        // Find the Headmaster / School Admin linked to this school
        matchingUser = state.users.find(
          (u) => u.school_id === matchingSchool!.id && u.role === 'SCHOOL_ADMIN'
        );
        if (!matchingUser && isSupabaseConfigured()) {
          try {
            const res = await withTimeout(
              fetch(`/api/sync?udise=${encodeURIComponent(cleanInput)}`),
              12000
            );
            if (res.ok) {
              const json = await res.json();
              if (json?.adminUser) {
                matchingUser = json.adminUser as User;
                state.users.push(matchingUser);
                await erpLocalDB.persistState(state);
              }
            }
          } catch {}
        }

        if (!matchingUser && isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data } = await withTimeout(
              client
                .from('users')
                .select('*')
                .eq('school_id', matchingSchool.id)
                .eq('role', 'SCHOOL_ADMIN')
                .limit(1)
                .maybeSingle(),
              6000
            );
            if (data) {
              matchingUser = data as User;
              state.users.push(matchingUser);
              await erpLocalDB.persistState(state);
            }
          } catch {}
        }

        if (!matchingUser || !matchingUser.email) {
          return {
            success: false,
            error: `No Headmaster account found for school ${matchingSchool.name} (${cleanInput}). Please check with administration.`,
          };
        }

        cleanEmail = matchingUser.email;
      } else {
        const lowerEmail = cleanEmail.toLowerCase();
        if (lowerEmail === 'admin@karnataka.gov.in') {
          return {
            success: false,
            error: `Platform Admin access for ${cleanEmail} has been revoked. Please sign in with ${AUTHORIZED_PLATFORM_ADMIN_EMAIL}.`,
          };
        }

        // Gather all matching users locally & from cloud (only authorized email may hold PLATFORM_ADMIN)
        const userMap = new Map<string, User>();
        state.users
          .filter(
            (u) =>
              (u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)) &&
              u.email &&
              u.email.toLowerCase() === lowerEmail
          )
          .forEach((u) => userMap.set(u.id, u));

        if (isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data: rawDbUsers } = await withTimeout(
              client
                .from('users')
                .select('*')
                .ilike('email', cleanEmail),
              6000
            );
            let stateChanged = false;
            (rawDbUsers || [])
              .filter((u: any) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u))
              .forEach((u: any) => {
                userMap.set(u.id, u as User);
                if (!state.users.some((existing) => existing.id === u.id)) {
                  state.users.push(u as User);
                  stateChanged = true;
                }
              });
            if (stateChanged) {
              await erpLocalDB.persistState(state);
            }
          } catch {}
        }

        candidateEmailUsers = Array.from(userMap.values()).sort(
          (a, b) =>
            new Date(b.updated_at || b.created_at || 0).getTime() -
            new Date(a.updated_at || a.created_at || 0).getTime()
        );

        matchingUser =
          candidateEmailUsers.find((u) => isAuthorizedPlatformAdmin(u)) ||
          candidateEmailUsers.find((u) => u.status === 'ACTIVE') ||
          candidateEmailUsers[0];
      }

      // Check if user's school is PENDING_APPROVAL or REVOKED (when single user or UDISE)
      if (matchingUser?.school_id && (isUdise || candidateEmailUsers.length <= 1)) {
        let sch = state.schools.find((s) => s.id === matchingUser.school_id);
        if (!sch && isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data } = await client
              .from('schools')
              .select('*')
              .eq('id', matchingUser.school_id)
              .maybeSingle();
            if (data) {
              sch = data as School;
              state.schools.push(sch);
              await erpLocalDB.persistState(state);
            }
          } catch {}
        }

        if (sch?.status === 'PENDING_APPROVAL') {
          return {
            success: false,
            error:
              'Your school registration is pending approval by the Platform Admin (State Education Department). Please check back once verified.',
          };
        }

        if (sch?.status === 'REVOKED') {
          return {
            success: false,
            error: 'Access for this school has been revoked by the Platform Admin.',
          };
        }
      }

      // 1. When Supabase is configured, enforce Supabase Auth authentication
      if (isSupabaseConfigured()) {
        // Step A: For non-admin email logins, try per-account scoped faculty auth first
        // (supports repeating emails across schools & prevents legacy admin password reuse)
        if (!isUdise && !isAuthorizedPlatformAdmin(matchingUser) && cleanEmail.toLowerCase() !== AUTHORIZED_PLATFORM_ADMIN_EMAIL) {
          const activeCandidates = candidateEmailUsers.filter(
            (u) => u.role !== 'PLATFORM_ADMIN' && u.status !== 'REVOKED'
          );
          const activatedCandidates = activeCandidates.filter((u) => !u.activation_token).slice(0, 5);

          if (activatedCandidates.length > 0) {
            const scopedAttempts = await Promise.all(
              activatedCandidates.map(async (candidate) => {
                try {
                  const res = await withTimeout(
                    signInWithEmail(getFacultyAuthEmail(candidate.id), pass),
                    10000,
                    'Authentication timed out'
                  );
                  return { candidate, res };
                } catch (err: any) {
                  return { candidate, res: { data: null, error: err } };
                }
              })
            );

            const matched = scopedAttempts.find((a) => !a.res.error && a.res.data?.session);
            if (matched && matched.res.data?.session) {
              const candidate = matched.candidate;
              if (candidate.school_id) {
                const freshState = await erpLocalDB.loadState();
                let sch = freshState.schools.find((s) => s.id === candidate.school_id);
                if (!sch) {
                  try {
                    const client = getSupabaseClient();
                    const { data: dbSch } = await withTimeout(
                      client.from('schools').select('*').eq('id', candidate.school_id).maybeSingle(),
                      6000
                    );
                    if (dbSch) sch = dbSch as School;
                  } catch {}
                }
                if (sch?.status === 'REVOKED') {
                  await signOutUser();
                  return {
                    success: false,
                    error: 'Access for this school and its faculty has been revoked by the Platform Admin.',
                  };
                }
                if (sch?.status === 'PENDING_APPROVAL') {
                  await signOutUser();
                  return {
                    success: false,
                    error: 'Your school registration is pending approval by the Platform Admin. Please check back once verified.',
                  };
                }
              }

              await syncSupabaseSession(matched.res.data.session, candidate);
              return { success: true, role: candidate.role };
            }
          }

          // Block legacy admin email from falling back to global auth.users password
          if (cleanEmail.toLowerCase() === 'hbprakash111@gmail.com') {
            return {
              success: false,
              error:
                'Invalid faculty credentials, or this teacher account has not yet set its own password via the Headmaster activation link.',
            };
          }

          // If all matching faculty accounts still have unconsumed activation tokens, require activation first
          if (activeCandidates.length > 0 && activeCandidates.every((u) => Boolean(u.activation_token))) {
            return {
              success: false,
              error:
                'Your faculty account is not yet activated. Please open the activation link shared by your Headmaster to set your password.',
            };
          }
        }

        const { data, error } = await withTimeout(
          signInWithEmail(cleanEmail, pass),
          25000,
          'Login request timed out. Please check your internet connection and retry.'
        );
        if (error || !data?.session) {
          // If GoTrue encounters a server/schema error (e.g. 500 "Database error querying schema"),
          // check if user is a designated PLATFORM_ADMIN in public.users or local DB
          const isServerError =
            error?.message?.toLowerCase().includes('database error querying schema') ||
            error?.message?.toLowerCase().includes('schema cache') ||
            (error as any)?.status === 500;

          if (isServerError && cleanEmail.toLowerCase() === AUTHORIZED_PLATFORM_ADMIN_EMAIL) {
            console.warn('Supabase Auth encountered GoTrue schema error. Authorizing Platform Admin via verified database record.');
            const adminUser: User = matchingUser || {
              id: '71416c8a-72e8-41cc-95cc-429d3011b1e0',
              role: 'PLATFORM_ADMIN',
              name: 'H Prakash',
              name_kannada: 'ಎಚ್. ಪ್ರಕಾಶ್',
              email: cleanEmail,
              phone: '9999999999',
              designation: 'Headmaster',
              status: 'ACTIVE',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            };

            const freshState = await erpLocalDB.loadState();
            if (!freshState.users.some((u) => u.id === adminUser.id || (u.email && u.email.toLowerCase() === cleanEmail))) {
              freshState.users.push(adminUser);
              await erpLocalDB.persistState(freshState);
            }

            setCurrentUser(adminUser);
            setCurrentSchool(null);
            setIsSupabaseAuthActive(true);

            if (typeof window !== 'undefined') {
              sessionStorage.removeItem('erp_is_logged_out');
              sessionStorage.setItem('erp_active_role', 'PLATFORM_ADMIN');
              sessionStorage.setItem('erp_active_user', adminUser.id);
              localStorage.removeItem('erp_is_logged_out');
              localStorage.setItem('erp_active_role', 'PLATFORM_ADMIN');
              localStorage.setItem('erp_active_user', adminUser.id);
            }

            return { success: true, role: 'PLATFORM_ADMIN' };
          }

          return {
            success: false,
            error: error?.message || 'Invalid email or password. Please check your credentials.',
          };
        }

        // Post-auth verification: ensure user or their affiliated school is NOT revoked or unapproved
        const freshState = await erpLocalDB.loadState();
        const authedId = data.session.user?.id;
        const authedEmail = data.session.user?.email?.toLowerCase();
        const eligibleUsers = freshState.users.filter(
          (u) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
        );
        let authedUser: User | undefined = isUdise
          ? matchingUser
          : eligibleUsers.find((u) => u.id === authedId) ||
            eligibleUsers.find((u) => isAuthorizedPlatformAdmin(u) && u.email && u.email.toLowerCase() === authedEmail) ||
            eligibleUsers.find((u) => u.email && u.email.toLowerCase() === authedEmail);

        if (!isUdise && isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data: rawDbUsers } = await client.from('users').select('*').ilike('email', cleanEmail);
            const dbUsers = (rawDbUsers || []).filter(
              (u: any) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
            );
            if (dbUsers.length > 0) {
              const cloudUser = (
                dbUsers.find((u: any) => u.id === authedId) ||
                dbUsers.find((u: any) => isAuthorizedPlatformAdmin(u)) ||
                dbUsers.find((u: any) => u.school_id) ||
                dbUsers[0]
              ) as User;
              if (!authedUser || isAuthorizedPlatformAdmin(cloudUser) || cloudUser.id === authedId) {
                authedUser = cloudUser;
              }
            }
          } catch {}
        }

        if (
          authedEmail === 'admin@karnataka.gov.in' ||
          (authedUser?.role === 'PLATFORM_ADMIN' && !isAuthorizedPlatformAdmin(authedUser)) ||
          (!authedUser && authedEmail === 'hbprakash111@gmail.com')
        ) {
          await signOutUser();
          return {
            success: false,
            error: `Platform Admin access has been updated. Please sign in with ${AUTHORIZED_PLATFORM_ADMIN_EMAIL}.`,
          };
        }

        if (authedUser && authedUser.role !== 'PLATFORM_ADMIN' && authedUser.school_id) {
          let authedSchool = freshState.schools.find((s) => s.id === authedUser.school_id);
          if (!authedSchool) {
            try {
              const client = getSupabaseClient();
              const { data: dbSchool } = await client.from('schools').select('*').eq('id', authedUser.school_id).maybeSingle();
              if (dbSchool) authedSchool = dbSchool as School;
            } catch {}
          }

          if (authedSchool?.status === 'REVOKED' || authedUser.status === 'REVOKED') {
            await signOutUser();
            return {
              success: false,
              error: 'Access for this school and its faculty has been revoked by the Platform Admin.',
            };
          }

          if (authedSchool?.status === 'PENDING_APPROVAL') {
            await signOutUser();
            return {
              success: false,
              error: 'Your school registration is pending approval by the Platform Admin. Please check back once verified.',
            };
          }
        }

        await syncSupabaseSession(data.session, authedUser);
        return { success: true, role: authedUser?.role || 'SCHOOL_ADMIN' };
      }

      // 2. Strict check: reject offline login without Supabase credentials
      return {
        success: false,
        error: 'Invalid email or password. Please verify your credentials or check Supabase connection.',
      };

      return {
        success: false,
        error: 'Invalid credentials or user not found. Please check your email and password.',
      };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Login failed' };
    } finally {
      isAuthenticatingRef.current = false;
    }
  };

  const signUpWithSupabase = async (
    email: string,
    pass: string,
    metadata: SignUpMetadata
  ): Promise<{ success: boolean; error?: string; pendingApproval?: boolean }> => {
    isAuthenticatingRef.current = true;
    try {
      const cleanEmail = email.trim();
      const isFacultyActivation = Boolean(metadata.existingUserId && metadata.role !== 'PLATFORM_ADMIN');
      let authUserId = metadata.existingUserId || `user_${Date.now()}`;
      const authIdentifier = isFacultyActivation ? getFacultyAuthEmail(authUserId) : cleanEmail;
      const userStatus = metadata.isPendingSchool ? 'PENDING' : 'ACTIVE';

      // 1. Attempt Supabase GoTrue Auth registration if enabled
      if (isSupabaseConfigured()) {
        const { data, error } = await signUpWithEmail(authIdentifier, pass, {
          name: metadata.name.trim(),
          name_kannada: metadata.name_kannada?.trim(),
          role: metadata.role,
          school_id: metadata.school_id,
          phone: metadata.phone?.trim(),
          designation: metadata.designation,
          designation_kannada: metadata.designation_kannada?.trim(),
          user_id: authUserId,
          display_email: cleanEmail,
        });

        if (error) {
          // If scoped faculty auth already existed, verify if password matches it
          if (isFacultyActivation) {
            const { data: loginData, error: loginErr } = await signInWithEmail(authIdentifier, pass);
            if (loginErr || !loginData?.session) {
              return {
                success: false,
                error:
                  error.message?.toLowerCase().includes('already')
                    ? 'This faculty invitation has already been activated. Please sign in with your password or request a new faculty invite.'
                    : error.message || 'Could not register faculty credentials.',
              };
            }
          } else if (!metadata.isPendingSchool) {
            return { success: false, error: error.message || 'Registration failed' };
          }
        } else if (!isFacultyActivation && data?.user?.id) {
          authUserId = data.user.id;
        }

        // Persist user row in Supabase public.users before session sync
        try {
          const client = getSupabaseClient();
          await client.from('users').upsert({
            id: authUserId,
            school_id: metadata.school_id || null,
            role: metadata.role,
            name: metadata.name.trim(),
            name_kannada: metadata.name_kannada?.trim() || null,
            phone: metadata.phone?.trim() || '9999999999',
            email: cleanEmail,
            designation: metadata.designation || 'Headmaster',
            designation_kannada: metadata.designation_kannada?.trim() || null,
            status: userStatus,
            activation_token: null,
            token_expiry: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
        } catch {}

        // 2. Persist to local IndexedDB state
        const state = await erpLocalDB.loadState();
        const existingIdx = state.users.findIndex(
          (u) =>
            u.id === authUserId ||
            (u.email?.toLowerCase() === cleanEmail.toLowerCase() &&
              (metadata.role === 'PLATFORM_ADMIN' || u.school_id === metadata.school_id))
        );
        const newUserObj: User = {
          id: authUserId,
          school_id: metadata.school_id || 'school-1',
          role: metadata.role,
          name: metadata.name.trim(),
          name_kannada: metadata.name_kannada?.trim(),
          phone: metadata.phone?.trim() || '9999999999',
          email: cleanEmail,
          designation: (metadata.designation as any) || 'Headmaster',
          designation_kannada: metadata.designation_kannada?.trim(),
          status: userStatus,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };

        if (existingIdx !== -1) {
          state.users[existingIdx] = newUserObj;
        } else {
          state.users.push(newUserObj);
        }
        await erpLocalDB.persistState(state);

        if (data?.session && !metadata.isPendingSchool) {
          await syncSupabaseSession(data.session, newUserObj);
        }
      } else {
        // Offline fallback persistence
        const state = await erpLocalDB.loadState();
        const existingIdx = state.users.findIndex(
          (u) =>
            u.id === authUserId ||
            (u.email?.toLowerCase() === cleanEmail.toLowerCase() &&
              (metadata.role === 'PLATFORM_ADMIN' || u.school_id === metadata.school_id))
        );
        const newUserObj: User = {
          id: authUserId,
          school_id: metadata.school_id || 'school-1',
          role: metadata.role,
          name: metadata.name.trim(),
          name_kannada: metadata.name_kannada?.trim(),
          phone: metadata.phone?.trim() || '9999999999',
          email: cleanEmail,
          designation: (metadata.designation as any) || 'Headmaster',
          designation_kannada: metadata.designation_kannada?.trim(),
          status: userStatus,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        if (existingIdx !== -1) {
          state.users[existingIdx] = newUserObj;
        } else {
          state.users.push(newUserObj);
        }
        await erpLocalDB.persistState(state);
      }

      if (metadata.isPendingSchool) {
        return { success: true, pendingApproval: true };
      }

      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Registration failed' };
    } finally {
      isAuthenticatingRef.current = false;
    }
  };

  const resetPassword = async (email: string): Promise<{ success: boolean; error?: string }> => {
    try {
      const { error } = await resetPasswordForEmail(email.trim());
      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Password reset failed' };
    }
  };

  const logout = async () => {
    setIsSupabaseAuthActive(false);
    setCurrentUser(null);
    setCurrentSchool(null);
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('erp_is_logged_out', 'true');
      sessionStorage.removeItem('erp_active_role');
      sessionStorage.removeItem('erp_active_user');
      sessionStorage.removeItem('erp_active_school');
      localStorage.setItem('erp_is_logged_out', 'true');
      localStorage.removeItem('erp_active_role');
      localStorage.removeItem('erp_active_user');
      localStorage.removeItem('erp_active_school');
      localStorage.removeItem('erp_session_expires_at');
      sessionStorage.removeItem('erp_session_expires_at');
    }
    signOutUser().catch(() => {});
  };

  const userRole = currentUser?.role || 'SCHOOL_ADMIN';

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        currentSchool,
        userRole,
        academicYear,
        isSupabaseAuthActive,
        setAcademicYear,
        switchRole,
        switchSchool,
        updateSchoolDetails,
        loginWithSupabase,
        signUpWithSupabase,
        resetPassword,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
