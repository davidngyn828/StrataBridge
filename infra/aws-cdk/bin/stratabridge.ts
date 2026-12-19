#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { buildApp } from '../lib/app';

const account = process.env.CDK_DEFAULT_ACCOUNT;
buildApp(new App(), account ? { account, region: process.env.CDK_DEFAULT_REGION } : undefined);
