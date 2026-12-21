import type { SpecialHoursService } from '../../src/tasks/special-hours.service';

// Existing worker tests exercise the send phase in isolation. The approval
// transaction itself is covered by hours-approval.integration.test.ts.
export async function dispatchWithTestApproval(service: SpecialHoursService,
    ...args: Parameters<SpecialHoursService['validateSubmission']>) {
  const {plan,signature} = await service.validateSubmission(...args);
  return service.dispatchValidated(plan,args[1],signature,async () => {});
}
