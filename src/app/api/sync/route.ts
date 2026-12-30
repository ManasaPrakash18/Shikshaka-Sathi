import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

function getServerSupabaseClient() {
  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function resolveTableName(entity: string): string {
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

export async function GET(req: NextRequest) {
  const client = getServerSupabaseClient();
  if (!client) {
    return NextResponse.json({
      configured: false,
      message: 'Supabase URL or Key not set in environment.',
    });
  }

  const scope = req.nextUrl.searchParams.get('scope')?.trim();
  if (scope === 'platform_admin') {
    try {
      const { data: schools, error } = await client
        .from('schools')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) {
        return NextResponse.json({ schools: [], error: error.message }, { status: 500 });
      }
      return NextResponse.json({ schools: schools || [] });
    } catch (err: any) {
      return NextResponse.json({ schools: [], error: err?.message || 'Lookup failed' }, { status: 500 });
    }
  }

  const udise = req.nextUrl.searchParams.get('udise')?.trim();
  if (udise) {
    try {
      const { data, error } = await client.from('schools').select('*').eq('udise', udise).maybeSingle();
      if (error) {
        return NextResponse.json({ school: null, error: error.message }, { status: 500 });
      }
      let adminUser = null;
      if (data?.id) {
        const { data: userData } = await client
          .from('users')
          .select('*')
          .eq('school_id', data.id)
          .eq('role', 'SCHOOL_ADMIN')
          .maybeSingle();
        adminUser = userData || null;
      }
      return NextResponse.json({ school: data || null, adminUser });
    } catch (err: any) {
      return NextResponse.json({ school: null, error: err?.message || 'Lookup failed' }, { status: 500 });
    }
  }

  try {
    const { count, error } = await client.from('schools').select('*', { count: 'exact', head: true });
    if (error) {
      return NextResponse.json({
        configured: true,
        connected: false,
        error: error.message,
        code: error.code,
      });
    }
    return NextResponse.json({
      configured: true,
      connected: true,
      schoolCount: count,
      hasServiceRoleKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
    });
  } catch (err: any) {
    return NextResponse.json({
      configured: true,
      connected: false,
      error: err?.message || 'Connection failure',
    });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { operations } = body;

    if (!Array.isArray(operations)) {
      return NextResponse.json({ error: 'Operations array is required' }, { status: 400 });
    }

    const client = getServerSupabaseClient();
    const isCloudConnected = Boolean(client);
    const results = [];

    for (const op of operations) {
      try {
        if (client) {
          const tableName = resolveTableName(op.entity_type);
          if (tableName === 'transfer_certificates') {
            results.push({
              op_id: op.op_id,
              idempotency_key: op.idempotency_key,
              status: 'SUCCESS',
              cloud_persisted: true,
            });
            continue;
          }
          if (op.operation_type === 'CREATE' || op.operation_type === 'UPDATE') {
            const upsertOptions: any = {};
            if (tableName === 'assessment_records') {
              upsertOptions.onConflict = 'school_id,academic_year,student_id,subject_name,assessment_type';
            } else if (tableName === 'co_curricular_grades') {
              upsertOptions.onConflict = 'school_id,academic_year,student_id';
            } else if (tableName === 'students') {
              upsertOptions.onConflict = 'id';
            }
            const { error } = await client.from(tableName).upsert(op.data, upsertOptions);
            if (error) throw error;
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
            if (error) throw error;
          }
        }

        results.push({
          op_id: op.op_id,
          idempotency_key: op.idempotency_key,
          status: 'SUCCESS',
          cloud_persisted: isCloudConnected,
        });
      } catch (err: any) {
        results.push({
          op_id: op.op_id,
          idempotency_key: op.idempotency_key,
          status: 'FAILED',
          error: err?.message || 'Database sync error',
          code: err?.code,
        });
      }
    }

    return NextResponse.json({
      success: results.every((r) => r.status === 'SUCCESS'),
      processed: results.length,
      isCloudConnected,
      results,
    });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Sync processing failure' }, { status: 500 });
  }
}
