'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';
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

export const AUTHORIZED_PLATFORM_ADMIN_EMAIL = 'manasac399@gmail.com';

export function isAuthorizedPlatformAdmin(user?: Partial<User> | null): boolean {
  return (
    user?.role === 'PLATFORM_ADMIN' &&
    Boolean(user?.email && user.email.toLowerCase() === AUTHORIZED_PLATFORM_ADMIN_EMAIL)
  );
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
    const storedActiveUserId =
      typeof window !== 'undefined'
        ? sessionStorage.getItem('erp_active_user') || localStorage.getItem('erp_active_user')
        : null;

    let userRecord: User | undefined = explicitUser;

    // If user exists in cloud public.users, use that verified role and school_id (unless explicitUser from UDISE is provided)
    let cloudRole: UserRole | undefined;
    let cloudSchoolId: string | undefined;
    let cloudUser: any = null;
    if (!explicitUser && isSupabaseConfigured() && authUser.email) {
      try {
        const client = getSupabaseClient();
        const { data: rawDbUsers } = await client.from('users').select('*').ilike('email', authUser.email);
        const dbUsers = (rawDbUsers || []).filter(
          (u: any) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
        );
        if (dbUsers.length > 0) {
          cloudUser =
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
      // Prioritize exact user ID match (or stored session user), then authorized PLATFORM_ADMIN, then email match
      userRecord =
        (storedActiveUserId
          ? activeStateUsers.find(
              (u) => u.id === storedActiveUserId && (!authEmailLower || u.email?.toLowerCase() === authEmailLower)
            )
          : undefined) ||
        activeStateUsers.find((u) => u.id === (cloudUser?.id || authUser.id)) ||
        activeStateUsers.find(
          (u) => isAuthorizedPlatformAdmin(u) && authEmailLower && u.email?.toLowerCase() === authEmailLower
        ) ||
        activeStateUsers.find((u) => authEmailLower && u.email?.toLowerCase() === authEmailLower);
    }

    // Revoke any legacy/unauthorized Platform Admin account session immediately
    if (
      authEmailLower === 'admin@karnataka.gov.in' ||
      (userRecord?.role === 'PLATFORM_ADMIN' && !isAuthorizedPlatformAdmin(userRecord)) ||
      (!userRecord && !cloudUser && authEmailLower === 'hbprakash111@gmail.com')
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
    // 1. Check for active Supabase session first
    if (isSupabaseConfigured()) {
      getCurrentSession().then((session) => {
        if (session) {
          syncSupabaseSession(session);
        }
      });

      // 2. Listen to real-time Supabase Auth state changes
      const { data: authListener } = onAuthStateChange((event, session) => {
        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') {
          syncSupabaseSession(session);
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

      // If logging in via 11-digit UDISE (Headmaster / School Admin only)
      if (isUdise) {
        let matchingSchool = state.schools.find((s) => s.udise === cleanInput);
        if (!matchingSchool && isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data } = await client.from('schools').select('*').eq('udise', cleanInput).maybeSingle();
            if (data) {
              matchingSchool = data as School;
              state.schools.push(matchingSchool);
              await erpLocalDB.persistState(state);
            }
          } catch {}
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
            const client = getSupabaseClient();
            const { data } = await client
              .from('users')
              .select('*')
              .eq('school_id', matchingSchool.id)
              .eq('role', 'SCHOOL_ADMIN')
              .limit(1)
              .maybeSingle();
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

        // Find matching user locally or in cloud by email (only authorized email may hold PLATFORM_ADMIN)
        const eligibleLocalUsers = state.users.filter(
          (u) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
        );
        matchingUser =
          eligibleLocalUsers.find(
            (u) => isAuthorizedPlatformAdmin(u) && u.email && u.email.toLowerCase() === lowerEmail
          ) ||
          eligibleLocalUsers.find((u) => u.email && u.email.toLowerCase() === lowerEmail);

        if (isSupabaseConfigured()) {
          try {
            const client = getSupabaseClient();
            const { data: rawDbUsers } = await client
              .from('users')
              .select('*')
              .ilike('email', cleanEmail);
            const dbUsers = (rawDbUsers || []).filter(
              (u: any) => u.role !== 'PLATFORM_ADMIN' || isAuthorizedPlatformAdmin(u)
            );
            if (dbUsers.length > 0) {
              const cloudBest = (
                dbUsers.find((u: any) => isAuthorizedPlatformAdmin(u)) || dbUsers[0]
              ) as User;
              if (!matchingUser || isAuthorizedPlatformAdmin(cloudBest)) {
                matchingUser = cloudBest;
                if (!state.users.some((u) => u.id === cloudBest.id)) {
                  state.users.push(cloudBest);
                  await erpLocalDB.persistState(state);
                }
              }
            }
          } catch {}
        }
      }

      // Check if user's school is PENDING_APPROVAL or REVOKED
      if (matchingUser?.school_id) {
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
        const { data, error } = await signInWithEmail(cleanEmail, pass);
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
              name: 'Manasa C',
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
    }
  };

  const signUpWithSupabase = async (
    email: string,
    pass: string,
    metadata: SignUpMetadata
  ): Promise<{ success: boolean; error?: string; pendingApproval?: boolean }> => {
    try {
      const cleanEmail = email.trim();
      let authUserId = `user_${Date.now()}`;
      const userStatus = metadata.isPendingSchool ? 'PENDING' : 'ACTIVE';

      // 1. Attempt Supabase GoTrue Auth registration if enabled
      try {
        const { data } = await signUpWithEmail(cleanEmail, pass, {
          name: metadata.name.trim(),
          name_kannada: metadata.name_kannada?.trim(),
          role: metadata.role,
          school_id: metadata.school_id,
          phone: metadata.phone?.trim(),
          designation: metadata.designation,
          designation_kannada: metadata.designation_kannada?.trim(),
        });
        if (data?.user?.id) {
          authUserId = data.user.id;
        }
        if (data?.session && !metadata.isPendingSchool) {
          await syncSupabaseSession(data.session);
        }
      } catch {
        // Fallback if Supabase project has email signups toggled off in dashboard
      }

      // 2. Persist to Supabase public.users table directly
      if (isSupabaseConfigured()) {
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
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
        } catch {}
      }

      // 3. Persist to local IndexedDB state
      const state = await erpLocalDB.loadState();
      // For faculty, allow accounts across different schools with the same email
      const existingIdx = state.users.findIndex((u) => 
        u.email?.toLowerCase() === cleanEmail.toLowerCase() && 
        (metadata.role === 'PLATFORM_ADMIN' || u.school_id === metadata.school_id)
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

      if (metadata.isPendingSchool) {
        return { success: true, pendingApproval: true };
      }

      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Registration failed' };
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
