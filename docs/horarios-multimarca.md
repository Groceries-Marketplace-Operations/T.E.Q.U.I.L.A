# Business hours in Tequila

In **Tasks → New Task**, select **🧪 Business Hours Update** in Operations and choose **Download template**. The permanent and specific-day tasks remain separate and continue to use their original forms. Send this English workbook directly to the merchant or fill it in yourself. You can include multiple brands, individual stores, weekly hours and special dates in the same upload.

Anyone who can create this task in Operations can select any brand with an active integration, even if another person manages it. Only stores marked **Integrated** or **Online** are eligible. Updating hours keeps the current brand owner in place.

Use **Download examples by brand** to see real store schedules captured on December 15, 2026. Only the brand owner, administrators and super administrators can download these private examples. The **Hours** sheet in each example is filled with real schedules for three stores. Uploading opens a preview. Confirming a file in live mode can replace real schedules. **Completed example** keeps a reference copy, and **Examples** provides guidance. Dates in the past are for reference only.

## Fill in Hours

Enter changes in **Hours** starting on row 8. Keep the eight headers in row 7. Tequila ignores **Examples** and **Completed example**. The first explains how to enter each kind of change. The second shows a finished workbook with fictional data in the blank template.

| Brand Name | Brand ID | Shop ID | Store Name | From | To | Hours | Second shift |
| --- | --- | --- | --- | --- | --- | --- | --- |
| North Market | | ALL | | Monday | Saturday | 08:00-18:00 | |
| North Market | | ALL | | Sunday | | Closed | |
| | | 5700000000000000001 | Central | Sunday | | 09:00-13:00 | 15:00-19:00 |
| North Market | | ALL | | 2030-12-01 | 2030-12-30 | 08:00-20:00 | |
| | | 5700000000000000001 | | 2030-12-24 | | Closed | |
| | 1000000000000000002 | ALL | | 2030-12-24 | | Open 24 hours | |

In this example, Central normally opens twice on Sundays. During the 30-day December period it follows the brand's special hours except on December 24, when it closes. The other brand opens all day on December 24.

- **One store.** Paste its 19-digit Shop ID as text. Tequila looks up the brand and integration details. Optional names and IDs must match the catalog.
- **Entire brand.** Enter ALL under Shop ID and give the exact Brand Name or Brand ID. Use Brand ID if the name is ambiguous. Leave Store Name blank. The change covers the brand's integrated and online stores.
- **Weekly hours.** Use weekdays in From and To, in Monday-to-Sunday order. Cover all seven days, including days marked Closed. Keep at least one day open. A store can inherit days from its brand's ALL rows in the same workbook.
- **Special dates.** Use Excel dates or YYYY-MM-DD. Both endpoints are included. Leave To blank for one date or one weekday. Use separate rows for weekdays and calendar dates. Tequila checks for past dates in Mexico City time.
- **Two shifts.** Enter one local time range in Hours and another in Second shift. They cannot overlap. To cross midnight, end one row at 24:00 and begin the next day at 00:00.
- **Other choices.** Enter Closed, Open 24 hours or No change in Hours and leave Second shift blank. No change skips the row. Blank rows are also skipped.

## What changes

A store row takes priority over ALL for that same weekday or date, regardless of row order. Repeating a weekday or overlapping dates for the same store or the same brand at the same level causes an error. A special date takes priority over the regular weekly schedule for that date.

**A weekly update replaces the full weekly schedule. A special date update replaces all shifts on each included date.** Include both shifts if the store should keep both. Other special dates stay in place.

## Review and confirmation

Upload the workbook to preview the results. Tequila skips rows for well-formed Shop IDs missing from the catalog and lists their original cells for review. A skipped ID never expands to a whole brand. If all rows are skipped, no tasks are created. If Tequila flags an existing store, check its status and the brand’s integration. Correct any invalid IDs or hours. Check each store's weekly schedule and special dates. Fix any reported cells and upload again. Filters only change the preview. Confirmation covers all the changes in the workbook.

When you confirm, Tequila checks your permission to create the task in Operations again and verifies each brand’s integration and each store’s eligibility.

Under **Hours file history · 15 days**, the uploader and authorized administrators can download valid Excel files, including previews, from the same task type where they were uploaded. This also applies to the separate weekly and specific-day forms. The encrypted copies expire 15 days after upload. Cleanup runs at startup and every minute. Files already removed under the previous policy cannot be recovered.

For a submitted request, authorized users can download its original Excel file from the request history during the same 15 days. Tequila can display the detailed preview while the original file, permissions and catalog still match. The request record and linked task results remain separate. Check the task for the outcome of an update.

If approval is required, it must arrive within 24 hours of the original preview and before the scheduled time. Retaining a workbook for review does not extend that deadline or allow a stale submission.

Use .xlsx files up to 5 MB, with up to 20,000 rows and 20,000 stores per schedule type. Special dates allow up to 366 dates per store and 100,000 resulting store periods.

## Activation and operations

After deploying the new handler, run `ops/enable-business-hours.sql` once against the intended database. It locates the section shared by the two existing schedules, registers a dedicated handler and adds the pilot task type without changing either existing task. To pause new submissions, deactivate the pilot task type only. The operating team can filter the task list by the pilot type to evaluate its performance.

The optional brand examples are private encrypted snapshots kept under `uploads/.hours-examples`, separate from user uploads and the source repository.

Store the comparison guides as `Tequila-Business-Hours-Guide.pdf` and `Tequila-Guia-de-horarios.pdf` in the same private directory. Users who can create a task in any of the three business hours forms can download either language from that form.

`BULK_PERMANENT_HOURS_LIVE` and `BULK_SPECIAL_HOURS_LIVE` default to false. If any requested update is disabled, the entire upload stays in preview. For mixed uploads, enable both settings to allow confirmation. Keep the same configuration, encryption key and shared `uploads` storage for the API and worker.

A confirmation is valid for 15 minutes. Tequila rechecks the workbook and target stores, creates one task per brand and schedule type in a transaction, then activates eligible tasks. Reusing a confirmation cannot create duplicate tasks. Check the tasks for individual store results.

Before enabling updates broadly, run an authorized pilot on one test store. Verify weekday numbering, closures, both shifts and the preserved special dates. The special dates worker requires the complete special calendar before writing.
