/** What the AI may ask to draw; apart from the renderer, so validation does not load sharp */
import { z } from 'zod';

const MAX_SERIES = 3;

export const chartSchema = z
  .object({
    type: z.enum(['bar', 'line']),
    title: z.string().min(1).max(120),
    unit: z.string().max(12).default(''),
    labels: z.array(z.string().min(1).max(60)).min(1).max(31),
    series: z
      .array(z.object({ name: z.string().max(40), values: z.array(z.number().finite()) }))
      .min(1)
      .max(MAX_SERIES),
  })
  .refine((chart) => chart.series.every((s) => s.values.length === chart.labels.length), {
    error: 'every series needs exactly one value per label',
  })
  .refine(
    (chart) => chart.type === 'line' || chart.series.every((s) => s.values.every((v) => v >= 0)),
    {
      error: 'bar values cannot be negative',
    },
  )
  .refine((chart) => chart.type === 'bar' || chart.labels.length > 1, {
    error: 'a line needs at least two labels',
  });
export type ChartInput = z.infer<typeof chartSchema>;
