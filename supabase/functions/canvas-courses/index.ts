import { activeCanvasCourses } from '../_shared/canvas_scheduled_sync.ts'
import { corsHeaders, entitledConnection, json } from '../_shared/canvas.ts'
import { DEV_MOCK_CANVAS_COURSES, isMockCanvasConnection } from '../_shared/mock_canvas.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  try {
    const { connection } = await entitledConnection(req)
    if (isMockCanvasConnection(connection.canvas_domain)) return json({ courses: DEV_MOCK_CANVAS_COURSES })
    const courses = await activeCanvasCourses(connection.canvas_domain, connection.canvas_token)
    return json({ courses })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Canvas course loading error.'
    console.error('canvas-courses error:', message)
    return json({ error: message }, 400)
  }
})
