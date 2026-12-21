import client from './client';

export interface SubmissionPolicyInput {
  restricted: boolean;
  sectionIds: string[];
  accountIds: string[];
  approvalRequired: boolean;
  version: string;
}

export interface TaskSubmissionPolicy extends SubmissionPolicyInput {
  businessHours: boolean;
  sections: Array<{ id: string; name: string }>;
  people: Array<{ id: string; name: string; email: string; sectionId: string | null }>;
}

const path = (id: string) => '/task-types/' + encodeURIComponent(id) + '/submission-policy';

export const taskSubmissionPolicyApi = {
  get: async (id: string) => (await client.get<TaskSubmissionPolicy>(path(id))).data,
  save: async (id: string, policy: SubmissionPolicyInput) =>
    (await client.put<TaskSubmissionPolicy>(path(id), policy)).data,
};
