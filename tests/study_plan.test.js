import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { supabaseClient } from '../js/modules/config.js';
import { getLocalDateKey } from '../js/modules/utils.js';

describe('AI Study Schedule & Workload Balancer', () => {
    let generateBalancedStudyPlan;
    let getStudyPlanInfeasibilityWarning;
    let renderStudyPlanDashboardWidget;
    let refreshStudyPlan;
    let getUnitNumber;
    let getLessonNumber;
    let ensureStudyPlanDayModalExists;
    let closeStudyPlanDayModal;
    let startStudyPlanTimer;
    let getStudyPlanMoveError;
    let getStudyPlanMoveTargets;
    let toggleStudyPlanAssignment;

    beforeAll(async () => {
        const mod = await import('../js/modules/studyPlan.js');
        generateBalancedStudyPlan = mod.generateBalancedStudyPlan || globalThis.generateBalancedStudyPlan;
        getStudyPlanInfeasibilityWarning = mod.getStudyPlanInfeasibilityWarning;
        renderStudyPlanDashboardWidget = mod.renderStudyPlanDashboardWidget;
        refreshStudyPlan = mod.refreshStudyPlan;
        getUnitNumber = mod.getUnitNumber || globalThis.getUnitNumber;
        getLessonNumber = mod.getLessonNumber || globalThis.getLessonNumber;
        ensureStudyPlanDayModalExists = mod.ensureStudyPlanDayModalExists || globalThis.ensureStudyPlanDayModalExists;
        closeStudyPlanDayModal = mod.closeStudyPlanDayModal || globalThis.closeStudyPlanDayModal;
        startStudyPlanTimer = mod.startStudyPlanTimer || globalThis.startStudyPlanTimer;
        getStudyPlanMoveError = mod.getStudyPlanMoveError || globalThis.getStudyPlanMoveError;
        getStudyPlanMoveTargets = mod.getStudyPlanMoveTargets || globalThis.getStudyPlanMoveTargets;
        toggleStudyPlanAssignment = mod.toggleStudyPlanAssignment;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    describe('completion activity', () => {
        it('records study activity only after the coursework update succeeds', async () => {
            localStorage.clear();
            localStorage.setItem('duevinci_study_calibration_enabled', 'false');
            const failedQuery = {
                update: vi.fn(function () { return this; }),
                eq: vi.fn(function () { return this; }),
                select: vi.fn(function () { return this; }),
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
            vi.spyOn(supabaseClient, 'from').mockReturnValue(failedQuery);
            vi.spyOn(console, 'error').mockImplementation(() => {});

            await toggleStudyPlanAssignment('task-failed', false, 'course-1');

            expect(failedQuery.update).toHaveBeenCalledWith({ is_completed: true, progress_percent: 100 });
            expect(localStorage.getItem('duevinci_activity_dates')).toBeNull();
        });

        it('records activity and 100 percent progress after a successful coursework update', async () => {
            localStorage.clear();
            localStorage.setItem('duevinci_study_calibration_enabled', 'false');
            const successfulQuery = {
                update: vi.fn(function () { return this; }),
                eq: vi.fn(function () { return this; }),
                select: vi.fn(function () { return this; }),
                maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'task-success' }, error: null }),
            };
            vi.spyOn(supabaseClient, 'from').mockReturnValue(successfulQuery);
            vi.stubGlobal('window', {});

            await toggleStudyPlanAssignment('task-success', false, 'course-1');

            expect(successfulQuery.update).toHaveBeenCalledWith({ is_completed: true, progress_percent: 100 });
            expect(JSON.parse(localStorage.getItem('duevinci_activity_dates'))).toContain(getLocalDateKey());
        });
    });

    describe('getUnitNumber and getLessonNumber Helpers', () => {
        it('extracts unit numbers from property and strings accurately', () => {
            expect(getUnitNumber({ unit_number: 3, title: 'Functions' })).toBe(3);
            expect(getUnitNumber({ title: 'Unit 2: Data Structures' })).toBe(2);
            expect(getUnitNumber({ title: 'Week 5: Algorithmic Complexity' })).toBe(5);
            expect(getUnitNumber({ title: 'Module 4: Databases' })).toBe(4);
            expect(getUnitNumber('Wk 1: Getting Started')).toBe(1);
            expect(getUnitNumber({ title: 'General Assignment' })).toBe(0);
        });

        it('extracts lesson numbers from titles and strings in proper sequential format', () => {
            expect(getLessonNumber({ lesson_number: 1, title: 'Intro' })).toBe(1);
            expect(getLessonNumber({ title: 'Lesson 1: Intro to Python' })).toBe(1);
            expect(getLessonNumber({ title: '↳ Lesson 2: Conditionals' })).toBe(2);
            expect(getLessonNumber({ title: '↳ Lesson 3: Iteration & Loops' })).toBe(3);
            expect(getLessonNumber({ title: '↳ Lesson 4: Functions & Scope' })).toBe(4);
            expect(getLessonNumber({ title: '↳ 1. Quickstart' })).toBe(1);
            expect(getLessonNumber({ title: '↳ Part 2: Working with Arrays' })).toBe(2);
            expect(getLessonNumber({ title: '↳ Step 3: Binary Trees' })).toBe(3);
            expect(getLessonNumber({ title: '↳ Sec 4: Dynamic Programming' })).toBe(4);
            expect(getLessonNumber({ title: 'Midterm Exam Review' })).toBe(999);
        });
    });

    describe('generateBalancedStudyPlan', () => {
        it('keeps a local evening Date on its local calendar day', () => {
            const script = `
                import { getLocalDateKey, smartParseDate } from './js/modules/utils.js';
                import { generateBalancedStudyPlan } from './js/modules/studyPlan.js';
                const localEvening = new Date(2026, 8, 15, 23, 59, 0);
                console.log(JSON.stringify({
                    key: getLocalDateKey(localEvening),
                    planDate: generateBalancedStudyPlan([], [], localEvening, 1)[0].date,
                    parsedSyllabusDate: smartParseDate('Sept 15, 2026 11:59 PM'),
                    parsedFallbackDate: smartParseDate('2026-09-15 23:59')
                }));
            `;
            const output = execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
                cwd: process.cwd(),
                env: { ...process.env, TZ: 'America/New_York' },
                encoding: 'utf8'
            });
            const result = JSON.parse(output.trim().split('\n').at(-1));

            expect(result).toEqual({
                key: '2026-09-15',
                planDate: '2026-09-15',
                parsedSyllabusDate: '2026-09-15',
                parsedFallbackDate: '2026-09-15'
            });
        });

        it('returns empty array when courses or assignments are missing', () => {
            expect(generateBalancedStudyPlan(null, null)).toEqual([]);
        });

        it('uses earlier eligible days to reduce a deadline-day pileup', () => {
            const courses = [
                { id: 'early', code: 'EARLY', name: 'Earlier work' },
                { id: 'deadline', code: 'DUE', name: 'Deadline work' },
            ];
            const assignments = [
                ...Array.from({ length: 12 }, (_, index) => ({
                    id: `early-${index}`,
                    course_id: 'early',
                    title: `Earlier task ${index}`,
                    due_date: '2026-08-23',
                    is_completed: false,
                })),
                ...Array.from({ length: 12 }, (_, index) => ({
                    id: `deadline-${index}`,
                    course_id: 'deadline',
                    title: `Deadline task ${index}`,
                    due_date: '2026-08-24',
                    is_completed: false,
                })),
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, new Date('2026-08-20T12:00:00'), 5);
            const dailyMinutes = plan.map((day) => day.totalMinutes);

            expect(Math.max(...dailyMinutes)).toBeLessThanOrEqual(125);
            expect([...dailyMinutes].sort((a, b) => a - b)).toEqual([100, 125, 125, 125, 125]);
        });

        it('enforces proper unit lesson organization and strict sequential order (Lesson 1 -> Lesson 2 -> Lesson 3 -> Lesson 4)', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'c1', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' }
            ];

            // Provide assignments in jumbled / out-of-order sequence with same due date (due today)
            const jumbledAssignments = [
                { id: 'a4', course_id: 'c1', unit_number: 1, title: '↳ Lesson 4: Object-Oriented Design', due_date: '2026-08-20', is_completed: false },
                { id: 'a2', course_id: 'c1', unit_number: 1, title: '↳ Lesson 2: Control Flow', due_date: '2026-08-20', is_completed: false },
                { id: 'a1', course_id: 'c1', unit_number: 1, title: '↳ Lesson 1: Syntax & Variables', due_date: '2026-08-20', is_completed: false },
                { id: 'a3', course_id: 'c1', unit_number: 1, title: '↳ Lesson 3: Functions & Modules', due_date: '2026-08-20', is_completed: false },
                { id: 'u1', course_id: 'c1', unit_number: 1, title: 'Unit 1: Programming Fundamentals', due_date: '2026-08-20', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, jumbledAssignments, baseDate, 3);
            const day1Blocks = plan[0].allBlocks;

            expect(day1Blocks.length).toBe(5);

            // Parent Unit 1 header should be first
            expect(day1Blocks[0].title).toBe('Unit 1: Programming Fundamentals');
            expect(day1Blocks[0].unitNumber).toBe(1);

            // Sub-lessons must strictly follow Lesson 1 -> 2 -> 3 -> 4 order
            expect(day1Blocks[1].title).toBe('Lesson 1: Syntax & Variables');
            expect(day1Blocks[1].lessonNumber).toBe(1);
            expect(day1Blocks[1].unitBadgeText).toBe('Unit 1');
            expect(day1Blocks[1].lessonBadgeText).toBe('Lesson 1');
            expect(day1Blocks[1].recommendation).toContain('Foundational concepts');

            expect(day1Blocks[2].title).toBe('Lesson 2: Control Flow');
            expect(day1Blocks[2].lessonNumber).toBe(2);
            expect(day1Blocks[2].recommendation).toContain('Sequential mastery for Lesson 2');

            expect(day1Blocks[3].title).toBe('Lesson 3: Functions & Modules');
            expect(day1Blocks[3].lessonNumber).toBe(3);
            expect(day1Blocks[3].recommendation).toContain('Sequential mastery for Lesson 3');

            expect(day1Blocks[4].title).toBe('Lesson 4: Object-Oriented Design');
            expect(day1Blocks[4].lessonNumber).toBe(4);
            expect(day1Blocks[4].recommendation).toContain('Advanced unit synthesis for Lesson 4');
        });

        it('organizes multi-unit courses sequentially (Unit 1 before Unit 2)', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'c1', code: 'MATH 101', name: 'Calculus I', emoji: '📐', color: '#10b981' }
            ];

            const multiUnitAssignments = [
                { id: 'u2l1', course_id: 'c1', unit_number: 2, title: '↳ Lesson 1: Derivatives', due_date: '2026-08-20', is_completed: false },
                { id: 'u1l2', course_id: 'c1', unit_number: 1, title: '↳ Lesson 2: Limit Laws', due_date: '2026-08-20', is_completed: false },
                { id: 'u1l1', course_id: 'c1', unit_number: 1, title: '↳ Lesson 1: Introduction to Limits', due_date: '2026-08-20', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, multiUnitAssignments, baseDate, 3);
            const titles = plan[0].allBlocks.map(b => b.title);

            expect(titles).toEqual([
                'Lesson 1: Introduction to Limits',
                'Lesson 2: Limit Laws',
                'Lesson 1: Derivatives'
            ]);
        });

        it('generates multi-day study schedule blocks leading up to deadlines with allBlocks and recommendations', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'c1', code: 'CS 101', name: 'Intro to Computer Science', emoji: '💻', color: '#4f46e5' },
                { id: 'c2', code: 'MATH 201', name: 'Linear Algebra', emoji: '📐', color: '#10b981' }
            ];
            const assignments = [
                { id: 'a1', course_id: 'c1', title: '↳ Python Data Structures', due_date: '2026-08-22', is_completed: false },
                { id: 'a2', course_id: 'c2', title: 'Linear Algebra Midterm Exam', due_date: '2026-08-23', is_completed: false },
                { id: 'a3', course_id: 'c1', title: 'Reading Chapter 4: Big O Notation', due_date: '2026-08-24', is_completed: false },
                { id: 'a4', course_id: 'c1', title: 'Lab Assignment 2: Binary Search Trees', due_date: '2026-08-24', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 5);
            expect(plan.length).toBe(5);
            expect(plan[0].isToday).toBe(true);
            expect(plan[0].fullDate).toBeDefined();
            expect(plan[0].blocks.length).toBeGreaterThan(0);
            expect(plan[0].allBlocks.length).toBeGreaterThanOrEqual(plan[0].blocks.length);

            // Check that allBlocks has rich study plan details
            const examBlock = plan.flatMap(p => p.allBlocks).find(b => b.isExam);
            expect(examBlock).toBeDefined();
            expect(examBlock.durationMinutes).toBe(50);
            expect(examBlock.recommendation).toContain('Active recall');
            expect(examBlock.dueText).toBeDefined();

            // Reading block recommendation check
            const readingBlock = plan.flatMap(p => p.allBlocks).find(b => b.title.includes('Chapter 4'));
            if (readingBlock) {
                expect(readingBlock.recommendation).toContain('Synthesize key definitions');
            }
        });

        it('prioritizes overdue tasks on Today and parses ISO timestamps cleanly', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'c1', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' }
            ];
            const assignments = [
                { id: 'a1', course_id: 'c1', title: '↳ Overdue Lab', due_date: '2026-08-18T14:30:00Z', is_completed: false },
                { id: 'a2', course_id: 'c1', title: '↳ Future Lesson', due_date: '2026-08-22', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 3);
            const todayBlocks = plan[0].allBlocks;

            expect(todayBlocks.length).toBe(2);
            expect(todayBlocks[0].title).toBe('Overdue Lab');
            expect(todayBlocks[0].dueText).toContain('Overdue');
        });

        it('distributes multi-lesson units evenly across days leading up to deadline instead of dumping everything on Day 0', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'c1', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' }
            ];
            // 4 lessons due in 4 days (Aug 24)
            const assignments = [
                { id: 'u1', course_id: 'c1', unit_number: 1, title: 'Unit 1: Fundamentals', due_date: '2026-08-24', is_completed: false },
                { id: 'l1', course_id: 'c1', unit_number: 1, title: '↳ Lesson 1: Syntax', due_date: '2026-08-24', is_completed: false },
                { id: 'l2', course_id: 'c1', unit_number: 1, title: '↳ Lesson 2: Logic', due_date: '2026-08-24', is_completed: false },
                { id: 'l3', course_id: 'c1', unit_number: 1, title: '↳ Lesson 3: Loops', due_date: '2026-08-24', is_completed: false },
                { id: 'l4', course_id: 'c1', unit_number: 1, title: '↳ Lesson 4: OOP', due_date: '2026-08-24', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 5);
            expect(plan.length).toBe(5);

            // Day 0 (Aug 20) should have Lesson 1
            expect(plan[0].allBlocks.map(b => b.title)).toContain('Lesson 1: Syntax');
            // Day 1 (Aug 21) should have Lesson 2
            expect(plan[1].allBlocks.map(b => b.title)).toContain('Lesson 2: Logic');
            // Day 2 (Aug 22) should have Lesson 3
            expect(plan[2].allBlocks.map(b => b.title)).toContain('Lesson 3: Loops');
            // Day 3 (Aug 23) should have Lesson 4
            expect(plan[3].allBlocks.map(b => b.title)).toContain('Lesson 4: OOP');
            // Day 4 (Aug 24, deadline day) should have Unit 1 deliverable
            expect(plan[4].allBlocks.some(b => b.title.includes('Unit 1: Fundamentals'))).toBe(true);

            // Day 0 should NOT be overloaded with all 5 items
            expect(plan[0].allBlocks.length).toBe(1);
        });

        it('rebalances independent classes away from an overloaded first day without crossing deadlines or rest days', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = Array.from({ length: 6 }, (_, index) => ({ id: `c${index}`, code: `C${index}`, name: `Class ${index}` }));
            const assignments = courses.map((course, index) => ({
                id: `a${index}`, course_id: course.id, title: `Lesson 1: Task ${index}`, due_date: '2026-08-23', is_completed: false,
            }));
            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 4, ['Fri']);
            expect(plan[1].isRestDay).toBe(true);
            expect(plan[0].totalMinutes).toBeLessThanOrEqual(120);
            expect(plan[1].totalMinutes).toBe(0);
            expect(plan.flatMap((day) => day.allBlocks).map((block) => block.taskId).sort()).toEqual(assignments.map((task) => task.id).sort());
            expect(plan.slice(0, 4).some((day, index) => index > 0 && !day.isRestDay && day.allBlocks.length > 0)).toBe(true);
        });

        it('only allows manual moves that preserve deadlines, rest days, and lesson sequence', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [{ id: 'c1', code: 'CS 101', name: 'Computer Science' }];
            const assignments = [
                { id: 'l1', course_id: 'c1', unit_number: 1, title: 'Lesson 1: Foundations', due_date: '2026-08-24', is_completed: false },
                { id: 'l2', course_id: 'c1', unit_number: 1, title: 'Lesson 2: Practice', due_date: '2026-08-24', is_completed: false }
            ];
            generateBalancedStudyPlan(courses, assignments, baseDate, 6, ['Fri']);

            expect(getStudyPlanMoveError('l1', '2026-08-21')).toContain('Rest days');
            expect(getStudyPlanMoveError('l1', '2026-08-23')).toContain('lessons in order');
            expect(getStudyPlanMoveError('l2', '2026-08-22')).toBe('');
            expect(getStudyPlanMoveError('l2', '2026-08-25')).toContain('due date');
            expect(getStudyPlanMoveTargets('l1').map((target) => target.date)).not.toContain('2026-08-21');
            expect(getStudyPlanMoveTargets('l1').map((target) => target.date)).not.toContain('2026-08-23');
        });

        it('progresses strictly lesson by lesson through Unit 1 before starting Unit 2, and pairs different subjects together on each day', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'cs', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' },
                { id: 'math', code: 'MATH 101', name: 'Calculus', emoji: '📐', color: '#10b981' }
            ];

            const assignments = [
                // CS 101: Unit 1 (2 lessons), Unit 2 (2 lessons)
                { id: 'cs_u1_l1', course_id: 'cs', unit_number: 1, title: '↳ CS Lesson 1: Syntax', due_date: '2026-08-26', is_completed: false },
                { id: 'cs_u1_l2', course_id: 'cs', unit_number: 1, title: '↳ CS Lesson 2: Logic', due_date: '2026-08-26', is_completed: false },
                { id: 'cs_u2_l1', course_id: 'cs', unit_number: 2, title: '↳ CS Lesson 1: Functions', due_date: '2026-08-26', is_completed: false },
                { id: 'cs_u2_l2', course_id: 'cs', unit_number: 2, title: '↳ CS Lesson 2: Recursion', due_date: '2026-08-26', is_completed: false },

                // MATH 101: Unit 1 (2 lessons), Unit 2 (2 lessons)
                { id: 'm_u1_l1', course_id: 'math', unit_number: 1, title: '↳ Math Lesson 1: Limits', due_date: '2026-08-26', is_completed: false },
                { id: 'm_u1_l2', course_id: 'math', unit_number: 1, title: '↳ Math Lesson 2: Continuity', due_date: '2026-08-26', is_completed: false },
                { id: 'm_u2_l1', course_id: 'math', unit_number: 2, title: '↳ Math Lesson 1: Derivatives', due_date: '2026-08-26', is_completed: false },
                { id: 'm_u2_l2', course_id: 'math', unit_number: 2, title: '↳ Math Lesson 2: Chain Rule', due_date: '2026-08-26', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 5);

            // Day 0: CS Unit 1 Lesson 1 + Math Unit 1 Lesson 1 (different subjects combined, Unit 1 only!)
            const day0Titles = plan[0].allBlocks.map(b => b.title);
            expect(day0Titles).toContain('CS Lesson 1: Syntax');
            expect(day0Titles).toContain('Math Lesson 1: Limits');
            expect(day0Titles).not.toContain('CS Lesson 1: Functions'); // Unit 2 must NOT be in Day 0

            // Day 1: CS Unit 1 Lesson 2 + Math Unit 1 Lesson 2
            const day1Titles = plan[1].allBlocks.map(b => b.title);
            expect(day1Titles).toContain('CS Lesson 2: Logic');
            expect(day1Titles).toContain('Math Lesson 2: Continuity');

            // Day 2: ONLY after finishing Unit 1 does Unit 2 start: CS Unit 2 Lesson 1 + Math Unit 2 Lesson 1
            const day2Titles = plan[2].allBlocks.map(b => b.title);
            expect(day2Titles).toContain('CS Lesson 1: Functions');
            expect(day2Titles).toContain('Math Lesson 1: Derivatives');

            // Day 3: CS Unit 2 Lesson 2 + Math Unit 2 Lesson 2
            const day3Titles = plan[3].allBlocks.map(b => b.title);
            expect(day3Titles).toContain('CS Lesson 2: Recursion');
            expect(day3Titles).toContain('Math Lesson 2: Chain Rule');
        });

        it('correctly tags assignments with priority (Urgent, Normal, Low) and type (Exam, Review, Lesson)', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'cs', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' }
            ];

            const assignments = [
                { id: 'a1', course_id: 'cs', title: 'Midterm Exam Practice', task_type: 'exam', priority: 'high', due_date: '2026-08-20', is_completed: false },
                { id: 'a2', course_id: 'cs', title: 'Unit 1 Comprehensive Review', task_type: 'review', priority: 'medium', due_date: '2026-08-20', is_completed: false },
                { id: 'a3', course_id: 'cs', title: 'Optional Enrichment Reading', task_type: 'reading', priority: 'low', due_date: '2026-08-20', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 3);
            const blocks = plan[0].allBlocks;

            const examBlock = blocks.find(b => b.taskId === 'a1');
            expect(examBlock).toBeDefined();
            expect(examBlock.isExam).toBe(true);
            expect(examBlock.typeBadgeText).toBe('🎯 Exam');
            expect(examBlock.priority).toBe('high');
            expect(examBlock.priorityBadgeText).toBe('🔥 Urgent');
            expect(examBlock.durationMinutes).toBe(50);

            const reviewBlock = blocks.find(b => b.taskId === 'a2');
            expect(reviewBlock).toBeDefined();
            expect(reviewBlock.isReview).toBe(true);
            expect(reviewBlock.typeBadgeText).toBe('📝 Review');
            expect(reviewBlock.priority).toBe('medium');
            expect(reviewBlock.priorityBadgeText).toBe('⚡ Normal');
            expect(reviewBlock.recommendation).toContain('Unit synthesis & review');

            const readingBlock = blocks.find(b => b.taskId === 'a3');
            expect(readingBlock).toBeDefined();
            expect(readingBlock.typeBadgeText).toBe('📚 Reading');
            expect(readingBlock.priority).toBe('low');
            expect(readingBlock.priorityBadgeText).toBe('🌱 Low');
        });

        it('guarantees that all units and lessons are scheduled and finished on or before their due date', () => {
            const baseDate = new Date(2026, 7, 20, 12);
            const courses = [
                { id: 'cs', code: 'CS 101', name: 'Computer Science', emoji: '💻', color: '#4f46e5' }
            ];

            // 6 lessons due in 3 days (Aug 23)
            const assignments = [
                { id: 'l1', course_id: 'cs', title: '↳ Lesson 1', due_date: '2026-08-23', is_completed: false },
                { id: 'l2', course_id: 'cs', title: '↳ Lesson 2', due_date: '2026-08-23', is_completed: false },
                { id: 'l3', course_id: 'cs', title: '↳ Lesson 3', due_date: '2026-08-23', is_completed: false },
                { id: 'l4', course_id: 'cs', title: '↳ Lesson 4', due_date: '2026-08-23', is_completed: false },
                { id: 'l5', course_id: 'cs', title: '↳ Lesson 5', due_date: '2026-08-23', is_completed: false },
                { id: 'l6', course_id: 'cs', title: '↳ Final Review Exam', task_type: 'exam', due_date: '2026-08-23', is_completed: false }
            ];

            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 7);

            // All 6 lessons must be scheduled across Day 0, Day 1, Day 2, Day 3 (before/on deadline Aug 23)
            const scheduledDays = plan.slice(0, 4); // Days 0 to 3
            const allScheduledTaskIds = scheduledDays.flatMap(d => d.assignedTasks.map(t => t.task.id));

            expect(allScheduledTaskIds).toContain('l1');
            expect(allScheduledTaskIds).toContain('l2');
            expect(allScheduledTaskIds).toContain('l3');
            expect(allScheduledTaskIds).toContain('l4');
            expect(allScheduledTaskIds).toContain('l5');
            expect(allScheduledTaskIds).toContain('l6');

            // No task should overflow past the due date (Days 4, 5, 6 should have 0 tasks from this deadline)
            expect(plan[4].assignedTasks.length).toBe(0);
            expect(plan[5].assignedTasks.length).toBe(0);

            // Verify that 'Final Review Exam' with task_type: 'exam' is properly typed as an Exam
            const examBlock = plan.flatMap(p => p.allBlocks).find(b => b.taskId === 'l6');
            expect(examBlock.isExam).toBe(true);
            expect(examBlock.typeBadgeText).toBe('🎯 Exam');
        });

        it('excludes chosen Rest Days from standard coursework while completing deliverables on time', () => {
            const baseDate = new Date(2026, 7, 20, 12); // Thursday (Thu = Day 0, Fri = Day 1, Sat = Day 2, Sun = Day 3, Mon = Day 4)
            const courses = [
                { id: 'bio', code: 'BIO 101', name: 'Biology', emoji: '🧬', color: '#10b981' }
            ];

            // 3 lessons due by Monday (Aug 24)
            const assignments = [
                { id: 'b1', course_id: 'bio', title: '↳ Lesson 1: Cells', due_date: '2026-08-24', is_completed: false },
                { id: 'b2', course_id: 'bio', title: '↳ Lesson 2: Genetics', due_date: '2026-08-24', is_completed: false },
                { id: 'b3', course_id: 'bio', title: '↳ Lesson 3: Ecology', due_date: '2026-08-24', is_completed: false }
            ];

            // Set Saturday (Sat) and Sunday (Sun) as Rest Days
            const plan = generateBalancedStudyPlan(courses, assignments, baseDate, 5, ['Sat', 'Sun']);

            const thuDay = plan[0]; // Thu (Day 0) - Active
            const friDay = plan[1]; // Fri (Day 1) - Active
            const satDay = plan[2]; // Sat (Day 2) - Rest Day
            const sunDay = plan[3]; // Sun (Day 3) - Rest Day
            const monDay = plan[4]; // Mon (Day 4) - Active

            expect(thuDay.isRestDay).toBe(false);
            expect(friDay.isRestDay).toBe(false);
            expect(satDay.isRestDay).toBe(true);
            expect(sunDay.isRestDay).toBe(true);

            // Rest days (Sat & Sun) must have 0 assigned coursework
            expect(satDay.assignedTasks.length).toBe(0);
            expect(sunDay.assignedTasks.length).toBe(0);

            // Active study days (Thu, Fri, Mon) must receive all 3 lessons
            const activeScheduledIds = [...thuDay.assignedTasks, ...friDay.assignedTasks, ...monDay.assignedTasks].map(t => t.task.id);
            expect(activeScheduledIds).toContain('b1');
            expect(activeScheduledIds).toContain('b2');
            expect(activeScheduledIds).toContain('b3');
        });

        it('never moves a deadline-day task past its due date just because it is a rest day', () => {
            const courses = [{ id: 'bio', code: 'BIO 101', name: 'Biology' }];
            const assignments = [{ id: 'due', course_id: 'bio', title: 'Lesson 1: Cells', due_date: '2026-08-22', is_completed: false }];
            const plan = generateBalancedStudyPlan(courses, assignments, new Date('2026-08-22T12:00:00'), 3, ['Sat']);

            expect(plan[0].isRestDay).toBe(true);
            expect(plan[0].assignedTasks.map(item => item.task.id)).toContain('due');
            expect(plan[1].assignedTasks).toHaveLength(0);
            expect(plan.unplacedDueToRestDays).toEqual([]);
        });

        it('marks future coursework unplaced when every day before its deadline is a rest day', () => {
            const courses = [{ id: 'bio', code: 'BIO 101', name: 'Biology' }];
            const assignments = [{ id: 'future', course_id: 'bio', title: 'Lesson 1: Cells', due_date: '2026-08-22', is_completed: false }];
            const plan = generateBalancedStudyPlan(courses, assignments, new Date('2026-08-20T12:00:00'), 3, ['Thu', 'Fri', 'Sat']);

            expect(plan.every((day) => day.isRestDay)).toBe(true);
            expect(plan.flatMap((day) => day.assignedTasks)).toHaveLength(0);
            expect(plan.unplacedDueToRestDays.map(({ task }) => task.id)).toEqual(['future']);
            expect(getStudyPlanInfeasibilityWarning(plan)).toContain('1 future coursework item could not be scheduled');
            expect(getStudyPlanInfeasibilityWarning(plan)).toContain('all available days in the current plan, course, and deadline windows');
        });

        it('shows an infeasibility warning in the dashboard and refresh confirmation', async () => {
            const dueDate = new Date();
            dueDate.setDate(dueDate.getDate() + 1);
            const assignments = [{
                id: 'future', course_id: 'bio', title: 'Lesson 1: Cells', due_date: getLocalDateKey(dueDate), is_completed: false,
            }];
            const courses = [{ id: 'bio', code: 'BIO 101', name: 'Biology', assignments }];
            const elements = {};
            const fakeClassList = () => ({ add() {}, remove() {}, contains() { return false; } });
            const fakeContainer = { html: '', replaceChildren() {} };
            Object.defineProperty(fakeContainer, 'innerHTML', {
                get() { return this.html; },
                set(html) {
                    this.html = html;
                    elements.studyPlanNotice = { textContent: '', className: '' };
                },
            });
            elements.studyPlanWidgetContainer = fakeContainer;
            vi.stubGlobal('document', {
                getElementById: (id) => elements[id] || null,
                createElement: (tagName) => ({
                    tagName,
                    className: '',
                    classList: fakeClassList(),
                    setAttribute() {},
                }),
                body: { appendChild(element) { elements[element.id] = element; } },
            });
            vi.stubGlobal('window', { currentUser: null, localCourses: courses, addEventListener() {} });
            vi.stubGlobal('localStorage', {
                getItem(key) { return key === 'duevinci_rest_days' ? JSON.stringify(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) : null; },
                setItem() {},
            });

            try {
                await renderStudyPlanDashboardWidget();
                expect(fakeContainer.innerHTML).toContain('future coursework item could not be scheduled');

                await refreshStudyPlan();

                expect(elements.studyPlanNotice.textContent).toContain('future coursework item could not be scheduled');
                expect(elements.studyPlanUpdateModal.innerHTML).toContain('Some coursework could not be scheduled');
                expect(elements.studyPlanUpdateModal.innerHTML).not.toContain('Your plan is up to date');
            } finally {
                vi.unstubAllGlobals();
            }
        });

        it('shares the last eligible day when multiple units have the same deadline', () => {
            const assignments = [1, 2, 3, 4].map((unit) => ({
                id: String(unit), course_id: 'c', title: `Unit ${unit} Quiz`, due_date: '2026-12-22'
            }));
            const plan = generateBalancedStudyPlan([{ id: 'c' }], assignments, '2026-12-21', 7, []);
            expect(plan.flatMap((day) => day.allBlocks.map((block) => block.taskId))).toEqual(['1', '2', '3', '4']);
            expect(plan.slice(2).every((day) => !day.allBlocks.length)).toBe(true);

            const restPlan = generateBalancedStudyPlan([{ id: 'c' }], assignments, '2026-12-21', 7, ['Tue']);
            expect(restPlan[0].allBlocks).toHaveLength(4);
        });

        it('keeps the interactive plan and course windows intact when previewing another plan', () => {
            const rows = [{ id: 'essay', course_id: 'c', title: 'Essay', due_date: '2026-12-27' }];
            generateBalancedStudyPlan([{ id: 'c' }], rows, '2026-12-21', 5, []);
            const targets = getStudyPlanMoveTargets('essay');
            expect(targets).toHaveLength(4);
            generateBalancedStudyPlan([], rows, '2026-12-21', 1, [], { cache: false });
            expect(getStudyPlanMoveTargets('essay')).toEqual(targets);
            generateBalancedStudyPlan([], [], '2026-12-21', 1, [], { cache: false });
            expect(getStudyPlanMoveTargets('essay')).toEqual(targets);
        });

        it('prioritizes an earlier unit deadline over unit number so no work is scheduled late', () => {
            const courses = [{ id: 'cs', code: 'CS 101', name: 'Computer Science' }];
            const assignments = [
                { id: 'unit1', course_id: 'cs', unit_number: 1, title: 'Lesson 1: Foundations', due_date: '2026-08-25', is_completed: false },
                { id: 'unit2', course_id: 'cs', unit_number: 2, title: 'Lesson 1: Urgent topic', due_date: '2026-08-21', is_completed: false }
            ];
            const plan = generateBalancedStudyPlan(courses, assignments, new Date('2026-08-20T12:00:00'), 6);
            const unit2Day = plan.findIndex(day => day.assignedTasks.some(item => item.task.id === 'unit2'));

            expect(unit2Day).toBeLessThanOrEqual(1);
        });

        it('manages rest days state via getRestDays, setRestDays, and toggleRestDay', () => {
            expect(typeof getRestDays).toBe('function');
            expect(typeof setRestDays).toBe('function');
            expect(typeof toggleRestDay).toBe('function');

            expect(getRestDays()).toEqual([]);
            setRestDays(['Sun', 'Sat']);
            // In test environment without real localStorage write failure, setRestDays executes without throw
            expect(() => toggleRestDay('Wed')).not.toThrow();
        });
    });

    describe('Modal and Timer Helpers', () => {
        it('exports modal and timer launcher functions safely', () => {
            expect(typeof ensureStudyPlanDayModalExists).toBe('function');
            expect(typeof closeStudyPlanDayModal).toBe('function');
            expect(typeof startStudyPlanTimer).toBe('function');
            
            // Calling them in non-DOM/node environment should not throw
            expect(() => ensureStudyPlanDayModalExists()).not.toThrow();
            expect(() => closeStudyPlanDayModal()).not.toThrow();
            expect(() => startStudyPlanTimer(25, 'Test Block')).not.toThrow();
        });
    });
});
