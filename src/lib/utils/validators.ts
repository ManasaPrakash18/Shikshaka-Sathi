/**
 * Unified Input Format Validators for Karnataka CCE ERP
 * Enforces strict validation rules:
 * - Password: min 8 chars, 1 uppercase, 1 lowercase, 1 number, 1 special character
 * - Phone: exactly 10 digits
 * - Email / Gmail: standard email format
 * - Aadhaar: exactly 12 digits
 */

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

/**
 * Validates password strength:
 * - Minimum length: 8 characters
 * - At least 1 uppercase letter (A-Z)
 * - At least 1 lowercase letter (a-z)
 * - At least 1 numerical character (0-9)
 * - At least 1 special character (!@#$%^&*...)
 */
export function validatePassword(password: string): ValidationResult {
  if (!password || password.length < 8) {
    return {
      isValid: false,
      error: 'Password must be at least 8 characters long.',
    };
  }

  if (!/[A-Z]/.test(password)) {
    return {
      isValid: false,
      error: 'Password must contain at least one uppercase letter (A-Z).',
    };
  }

  if (!/[a-z]/.test(password)) {
    return {
      isValid: false,
      error: 'Password must contain at least one lowercase letter (a-z).',
    };
  }

  if (!/[0-9]/.test(password)) {
    return {
      isValid: false,
      error: 'Password must contain at least one numerical character (0-9).',
    };
  }

  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?~`]/.test(password)) {
    return {
      isValid: false,
      error: 'Password must contain at least one special character (e.g. !@#$%^&*).',
    };
  }

  return { isValid: true };
}

/**
 * Validates phone number:
 * - Must and should have exactly 10 digits
 */
export function validatePhone(phone: string): ValidationResult {
  if (!phone) {
    return { isValid: false, error: 'Phone number is required.' };
  }

  const cleanPhone = phone.replace(/[\s\-\(\)\+]/g, '');
  // Discard country code 91 if 12 digits provided
  const digitsOnly = cleanPhone.startsWith('91') && cleanPhone.length === 12
    ? cleanPhone.slice(2)
    : cleanPhone;

  if (!/^\d{10}$/.test(digitsOnly)) {
    return {
      isValid: false,
      error: 'Phone number must have exactly 10 numerical digits.',
    };
  }

  return { isValid: true };
}

/**
 * Validates email address format
 */
export function validateEmail(email: string): ValidationResult {
  if (!email) {
    return { isValid: false, error: 'Email address is required.' };
  }

  const cleanEmail = email.trim();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!emailRegex.test(cleanEmail)) {
    return {
      isValid: false,
      error: 'Please enter a valid official email address (e.g. name@school.edu.in).',
    };
  }

  return { isValid: true };
}

/**
 * Validates Aadhaar card number:
 * - Must have exactly 12 numerical digits
 */
export function validateAadhaar(aadhaar: string): ValidationResult {
  if (!aadhaar) {
    return { isValid: false, error: 'Aadhaar number is required.' };
  }

  const cleanAadhaar = aadhaar.replace(/[\s\-]/g, '');
  if (!/^\d{12}$/.test(cleanAadhaar)) {
    return {
      isValid: false,
      error: 'Aadhaar number must contain exactly 12 numerical digits.',
    };
  }

  return { isValid: true };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day
  );
}

/**
 * Formats an ISO (YYYY-MM-DD) or DD-MM-YYYY date string strictly as dd-mm-yyyy.
 */
export function formatDobDDMMYYYY(dateStr?: string): string {
  if (!dateStr) return '';
  const trimmed = String(dateStr).trim();
  const isoMatch = trimmed.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    return `${isoMatch[3].padStart(2, '0')}-${isoMatch[2].padStart(2, '0')}-${isoMatch[1]}`;
  }
  const dmyMatch = trimmed.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    return `${dmyMatch[1].padStart(2, '0')}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[3]}`;
  }
  return trimmed;
}

/**
 * Parses Excel DOB cells (dd-mm-yyyy / dd/mm/yyyy strings, Excel serial numbers, or ISO yyyy-mm-dd)
 * into { isoDate: 'YYYY-MM-DD', displayDob: 'DD-MM-YYYY' }, or returns null if invalid.
 */
export function parseExcelDobDDMMYYYY(
  rawDob: unknown,
  excelParsedDate?: { y: number; m: number; d: number } | null
): { isoDate: string; displayDob: string } | null {
  if (rawDob === null || rawDob === undefined || String(rawDob).trim() === '') {
    return null;
  }

  const buildResult = (year: number, month: number, day: number) => {
    if (!isValidCalendarDate(year, month, day)) return null;
    const dd = String(day).padStart(2, '0');
    const mm = String(month).padStart(2, '0');
    const yyyy = String(year).padStart(4, '0');
    return {
      isoDate: `${yyyy}-${mm}-${dd}`,
      displayDob: `${dd}-${mm}-${yyyy}`,
    };
  };

  if (excelParsedDate && typeof rawDob === 'number') {
    return buildResult(excelParsedDate.y, excelParsedDate.m, excelParsedDate.d);
  }

  if (typeof rawDob === 'number' && Number.isFinite(rawDob)) {
    const excelEpochUtc = Date.UTC(1899, 11, 30);
    const parsed = new Date(excelEpochUtc + Math.floor(rawDob) * 86400000);
    return buildResult(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, parsed.getUTCDate());
  }

  if (rawDob instanceof Date && !Number.isNaN(rawDob.getTime())) {
    return buildResult(rawDob.getFullYear(), rawDob.getMonth() + 1, rawDob.getDate());
  }

  const str = String(rawDob).trim();

  // Primary format: dd-mm-yyyy (or d-m-yyyy, dd/mm/yyyy, dd.mm.yyyy)
  const dmyMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmyMatch) {
    return buildResult(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
  }

  // Fallback for ISO yyyy-mm-dd (4-digit year first)
  const isoMatch = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoMatch) {
    return buildResult(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  return null;
}
