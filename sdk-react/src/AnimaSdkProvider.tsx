/* eslint-disable @typescript-eslint/no-explicit-any */
import { ReactNode, createContext, useContext, useEffect, useRef, useState } from 'react';
import type { AnimaFiles, ProgressMessage, JobType, CodegenError } from '@animaapp/anima-sdk';
import { FigmaRestApi } from '@animaapp/anima-sdk';
import { initialProgress, createJob as sdkCreateJob, attachJob as sdkAttachJob, UseAnimaParams } from './job';


type Job =
  | { status: 'idle' }
  | {
    status: 'error';
    type: JobType;
    params: Record<string, any>;
    error: CreateJobError | CodegenError;
    sessionId: string | null;
    payload: Record<string, any>;
    progressMessages: ProgressMessage[];
  }
  | {
    status: 'pending';
    type: JobType;
    params: Record<string, any>;
    sessionId: string | null;
    payload: Record<string, any>;
    progressMessages: ProgressMessage[];
  }
  | {
    status: 'success';
    type: JobType;
    params: Record<string, any>;
    sessionId: string;
    payload: Record<string, any>;
    assets?: Array<{
      name: string;
      url: string;
    }>;
    files: AnimaFiles;
    progressMessages: ProgressMessage[];
  };

type AnimaSdkContextType = {
  createJob: <T extends UseAnimaParams = UseAnimaParams>(type: JobType, params: T) => Promise<void>;
  attachJob: <T extends UseAnimaParams = UseAnimaParams>(sessionId: string, params: T) => Promise<void>;
  job: Job;
  figmaRestApi: FigmaRestApi;
};

type Props = {
  figmaRestApi: FigmaRestApi;
  f2cUrl: string;
  l2cUrl: string;
  p2cUrl: string;
  jobsUrl?: string;
  children: ReactNode;
};

export class CreateJobError extends Error {
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'CreateJobError';
    this.cause = cause;
  }
}

export class AttachJobError extends Error {
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'AttachJobError';
    this.cause = cause;
  }
}

export class UnknownCodegenError extends Error {
  constructor() {
    super('');
    this.name = 'UnknownCodegenError';
  }
}

export const AnimaSdkContext = createContext<AnimaSdkContextType | null>(null);

export function AnimaSdkProvider({ figmaRestApi, f2cUrl, l2cUrl, p2cUrl, jobsUrl, children }: Props) {
  const [job, setJob] = useState<Job>({ status: 'idle' });
  const currentJobType = useRef<JobType | null>(null);
  const [rawState, setRawState] = useState(initialProgress);

  const mappingJobTypeToUrl: Record<JobType, string> = {
    f2c: f2cUrl,
    l2c: l2cUrl,
    p2c: p2cUrl,
  };

  const createJob = async (type: JobType, params: UseAnimaParams) => {
    if (job.status === 'pending') {
      throw new Error('A job is already in progress');
    }

    currentJobType.current = type;

    try {
      const url = mappingJobTypeToUrl[type];
      let jobSessionId: string | null = null;
      const { result, error } = await sdkCreateJob(
        url,
        'POST',
        params,
        (newState) => {
          jobSessionId = newState.jobSessionId;
          setRawState(newState);
        },
        jobsUrl
      );

      if (result) {
        const sessionId = result.sessionId;
        const files = result.files;
        const assets = result.assets

        setJob((job) => ({
          status: 'success',
          type,
          params: 'params' in job ? job.params : {},
          sessionId,
          payload: rawState.jobStatus,
          assets,
          files,
          progressMessages: rawState.progressMessages,
        }));

        return;
      }

      // It failed before the job had an id, so the caller has no job to follow.
      if (error && !jobSessionId) {
        throw error;
      }
    } catch (e) {
      currentJobType.current = null;

      const errorMessage = e instanceof Error ? e.message : 'Unknown error';
      const error = new CreateJobError(errorMessage, e);

      setJob({
        status: 'error',
        type,
        params,
        error,
        sessionId: rawState.jobSessionId ?? null,
        payload: rawState.jobStatus,
        progressMessages: rawState.progressMessages,
      });

      throw error;
    }
  };

  const attachJob = async (sessionId: string, params: UseAnimaParams) => {
    if (!jobsUrl) {
      throw new Error('jobsUrl is required in order to attach to a job');
    }

    try {
      const url = `${jobsUrl}/${sessionId}`;
      let jobSessionId: string | null = null;
      const { result, error } = await sdkAttachJob(url, params, (newState) => {
        jobSessionId = newState.jobSessionId;
        setRawState(newState);
      });

      if (result) {
        const files = result.files;
        const assets = result.assets;

        setJob((job) => ({
          status: 'success',
          type: rawState.jobType!,
          params: 'params' in job ? job.params : {},
          sessionId,
          payload: rawState.jobStatus,
          assets,
          files,
          progressMessages: rawState.progressMessages,
        }));

        return;
      }

      if (error && !jobSessionId) {
        throw error;
      }
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : 'Unknown error';
      const error = new AttachJobError(errorMessage, e);

      setJob({
        status: 'error',
        type: currentJobType.current!,
        params: {},
        error,
        sessionId,
        payload: rawState.jobStatus,
        progressMessages: rawState.progressMessages,
      });

      throw error;
    }
  };

  useEffect(() => {
    const jobType = currentJobType.current ?? rawState.jobType;
    if (!jobType) {
      return;
    }

    if (rawState.status === 'error' || rawState.status === 'aborted') {
      const error = rawState.error ?? new UnknownCodegenError();

      setJob((job) => ({
        status: 'error',
        type: jobType,
        params: 'params' in job ? job.params : {},
        error,
        sessionId: rawState.jobSessionId ?? null,
        payload: rawState.jobStatus,
        progressMessages: rawState.progressMessages,
      }));

      return;
    }

    if (rawState.status === 'pending') {
      setJob((job) => ({
        status: 'pending',
        type: jobType,
        params: 'params' in job ? job.params : {},
        sessionId: rawState.jobSessionId,
        payload: rawState.jobStatus,
        progressMessages: rawState.progressMessages,
      }));

      return;
    }
  }, [rawState]);

  return (
    <AnimaSdkContext.Provider
      value={{
        createJob,
        attachJob,
        job,
        figmaRestApi,
      }}
    >
      {children}
    </AnimaSdkContext.Provider>
  );
}

export function useAnimaSDK() {
  const context = useContext(AnimaSdkContext);

  if (!context) {
    throw new Error('useAnimaSDK must be used within AnimaSDKProvider');
  }

  return context;
}
