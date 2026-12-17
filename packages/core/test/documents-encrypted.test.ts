import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractPdfText, readDocument } from "../src/documents/index.js";
import { readWithPdfKit } from "../src/documents/pdf.js";
import { rc4 } from "../src/documents/pdf-crypto.js";

// One-page files holding "Encrypted hello" and "Second secret line", made
// with pypdf (an implementation independent of this reader): the same
// document encrypted with each variant of the standard security handler,
// with an empty user password and owner password "owner", or (locked-*)
// with the user password "pw".
const PLAIN =
	"JVBERi0xLjcKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA4MCAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeJxzClHQdzNUMDRRCElTMDdSMDcwUAhJUdBwzUsuqiwoSU1RyEjNycnXVAjJUjBQ0DWCyAanJufnpSgUpyYXpZYo5GTmpYIVuIYAAFHKFq4KZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9UeXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAKMDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMjQxIDAwMDAwIG4gCjAwMDAwMDAzOTIgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA2IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgo0NjIKJSVFT0YK";
const ENCRYPTED: Record<string, string> = {
	"RC4 40-bit":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggODAKPj4Kc3RyZWFtCsr/rARgwXgVlVP2tOtPu6BomSroDnPItFjWSrbqcfyAKvMmITNNbjE36mUqSqCMPfue53+UaMnp3Bp/cm0976JDgex6b2I3mrXmU4Fjq82VCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgMQovUiAyCi9MZW5ndGggNDAKL1AgNDI5NDk2NzI5MgovRmlsdGVyIC9TdGFuZGFyZAovTyA8YzkyNDIyNjg3ZmFjZWU2ODZlMzczZjEwYjVjN2QwNDczODA1MzE1MmY3ZTJlZTMwZTExYzY5ZWM0NDI1NzZhYj4KL1UgPDUwYjRkNWMwZTE5NDM2YzBhODMzZmI5MjI3OGI0MDk2NGEyZjFhYjQxMmZmM2E4OGZkOWI2Zjc0OWQ2ODY1NTQ+Cj4+CmVuZG9iagp4cmVmCjAgNwowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTIzIDAwMDAwIG4gCjAwMDAwMDAyNTEgMDAwMDAgbiAKMDAwMDAwMDQwMiAwMDAwMCBuIAowMDAwMDAwNDcyIDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgNwovUm9vdCAxIDAgUgovSUQgWyA8OWY3M2VjYjM0MTRkNDJjNzQyZmNhMjVkNGRjYjc5MGE+IDw5ZjczZWNiMzQxNGQ0MmM3NDJmY2EyNWQ0ZGNiNzkwYT4gXQovRW5jcnlwdCA2IDAgUgo+PgpzdGFydHhyZWYKNjg2CiUlRU9GCg==",
	"RC4 128-bit":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggODAKPj4Kc3RyZWFtCh6DJdSMn3XalPkSmwzqFRMv+HHoiztsHUzwixhtN66q+TCyc5e/85PpYhzwyRJQJq3/APXRfbpjswkkxA7ECF+lpn0xdhWBrwLGkHOUT/LNCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDU2NmZhODczZWUzM2M3OTdjZDNiOTA0ZmRhZGY4MTRhZmEzNGRmOWEzOGY2ZWQ0MWI5ODRlMmM2ZGEyYWE2ZjU+Ci9VIDxlNGEwNTAzOGEzZDUzMGE5ZjM4NWMxZTBkNzRlMjZhYzI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNjQgMDAwMDAgbiAKMDAwMDAwMDEyMyAwMDAwMCBuIAowMDAwMDAwMjUxIDAwMDAwIG4gCjAwMDAwMDA0MDIgMDAwMDAgbiAKMDAwMDAwMDQ3MiAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDcKL1Jvb3QgMSAwIFIKL0lEIFsgPGI0MThlYjY0Mjk0Mjg0YWI1NTk3MDIzZmQ0YTRiZmUyPiA8YjQxOGViNjQyOTQyODRhYjU1OTcwMjNmZDRhNGJmZTI+IF0KL0VuY3J5cHQgNiAwIFIKPj4Kc3RhcnR4cmVmCjY4NwolJUVPRgo=",
	"AES-128":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggMTEyCj4+CnN0cmVhbQrxrHeuiTfVXM1yTGuKwJ+k3Bxe7U0sDShe3O0YatkqUwp32c8ga4QtSFemwR/h6qq4ivx8sdrgrSgD403AePMRn2Os9FSwl6XF1zlp48XmbbIWeIoxk/yGoj9H8KfJTKw42F505JvBZWODgxUJYnSWCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgNAovUiA0Ci9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDU2NmZhODczZWUzM2M3OTdjZDNiOTA0ZmRhZGY4MTRhZmEzNGRmOWEzOGY2ZWQ0MWI5ODRlMmM2ZGEyYWE2ZjU+Ci9VIDxmZmE0NzVmZjkxNGNiN2ZhZDJiMzY1ZjhmNGYwNDIxYjI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4PgovQ0YgPDwKL1N0ZENGIDw8Ci9BdXRoRXZlbnQgL0RvY09wZW4KL0NGTSAvQUVTVjIKL0xlbmd0aCAxNgo+Pgo+PgovU3RtRiAvU3RkQ0YKL1N0ckYgL1N0ZENGCj4+CmVuZG9iagp4cmVmCjAgNwowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA2NCAwMDAwMCBuIAowMDAwMDAwMTIzIDAwMDAwIG4gCjAwMDAwMDAyNTEgMDAwMDAgbiAKMDAwMDAwMDQzNSAwMDAwMCBuIAowMDAwMDAwNTA1IDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgNwovUm9vdCAxIDAgUgovSUQgWyA8ODVmZjYwN2M1ODUxZjk2ZDgxMmRlMjk5ZTg3MDI1NDA+IDw4NWZmNjA3YzU4NTFmOTZkODEyZGUyOTllODcwMjU0MD4gXQovRW5jcnlwdCA2IDAgUgo+PgpzdGFydHhyZWYKODEyCiUlRU9GCg==",
	"AES-256 (R5)":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggMTEyCj4+CnN0cmVhbQr4plJxaQ4SbV9+pO4ORngogfwl6WXeJFM2H19WVRrc2XM5XcC2GanlZx6cqB//AD5KtkO6iT072t31L7JJkpKmXDwvoR/awv3cFRKNocHV6n9guGtwIvUBALcuNf+EMXbPFoSltmxDZNBz5ztLQPYCCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgNQovUiA1Ci9MZW5ndGggMjU2Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDk4ZDM5YzA4OGI4MjM4ZGI3NmE5OTZiY2EyYzhhMGVkZGVhMDRlZjM1NTAyMDBhYTRkZDAwZDhhYjliMmQ4MzQwMmE0MmUwMThlZmRmYzA3NTljNWNlMDEyOWE5NDIzMj4KL1UgPDk5MjEwYzJjMmYyOGU4MjNlYzEyNDQ3MTg4YjBmOGRlYTU0NGFkZGQ1NmQ3N2ZiMTg1MzdkNDViYmU4NmNjMThjZjFhNzJiN2I1NDExMDNiNWVhNjM0Zjg4ZWViNzJlZT4KL0NGIDw8Ci9TdGRDRiA8PAovQXV0aEV2ZW50IC9Eb2NPcGVuCi9DRk0gL0FFU1YzCi9MZW5ndGggMzIKPj4KPj4KL1N0bUYgL1N0ZENGCi9TdHJGIC9TdGRDRgovT0UgPDk2YmE5MDc1OWFlYThiZTY5NzJiMTZkNGYwNTE1MjEwOWUxY2ZkNTk1MGQ4ZjlmMzljZmUzM2E5ZDI4YTYwODA+Ci9VRSA8ZjFlNzlkOWRmY2UyZWVlOGE5ODRjMjI3NmY0OTBjYzUzY2RkNzg5NDFmN2MzY2NjYjA2ODRiNTA5ZWExZDgwNT4KL1Blcm1zIDxhZDQ0NDQyY2M2MTMwNDUzOTk3ZDZmMzllZWE1ZDJmMT4KPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY0IDAwMDAwIG4gCjAwMDAwMDAxMjMgMDAwMDAgbiAKMDAwMDAwMDI1MSAwMDAwMCBuIAowMDAwMDAwNDM1IDAwMDAwIG4gCjAwMDAwMDA1MDUgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA3Ci9Sb290IDEgMCBSCi9JRCBbIDw4YmU2Nzk2YTc0YWQ4N2JlMzIwYmQzNzZkYmM5OTQzYT4gPDhiZTY3OTZhNzRhZDg3YmUzMjBiZDM3NmRiYzk5NDNhPiBdCi9FbmNyeXB0IDYgMCBSCj4+CnN0YXJ0eHJlZgoxMDYwCiUlRU9GCg==",
	"AES-256 (R6)":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggMTEyCj4+CnN0cmVhbQoLcMg9pCsb4HPLjGIT1RtN/AacB3yYS0xrlAQbNpmndjUoFmZi7MdFp5fVkMQXQnkcgkfeyoSGXOvdgarPrfmZnerX5rXCI9EiCuJ+5ggxam8MfX9yKEsak8+Ykscfe7BF8teiaibzEN3EIBetsVEkCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgNQovUiA2Ci9MZW5ndGggMjU2Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDgzZmM3ODIxMjMxMzFjNGE4ODI2Y2ZhMjZhNzI0YmNlNTljYjMzN2IyM2QyZGI0YzVkNWIwZGM4YzYyOWVlZjNiY2E1NDM1YmYwNTJlYTM3YTZlYzJmZDIyMzgwYmQ2MD4KL1UgPGFmZmQ1NWU2MTNlYTBjNTAwZmIwZTg4ZWQ0MWFiMjQwMmEwOThjMDIyNmIyZWVkOGFjNjdiODBiMDI1MzhmMmUxZDNlMDE1ZDhhMmIxMjY2N2JkOTE4NTAwYzYwNTg3ZT4KL0NGIDw8Ci9TdGRDRiA8PAovQXV0aEV2ZW50IC9Eb2NPcGVuCi9DRk0gL0FFU1YzCi9MZW5ndGggMzIKPj4KPj4KL1N0bUYgL1N0ZENGCi9TdHJGIC9TdGRDRgovT0UgPDllNDgwODQ5OTE2NWFmNjdiNmQ5MzFkZTc0ZDc5MWJjN2JhZmYxYTZlYmU5YzAxMzNmNzNlMTNiMGI2NDRiMmM+Ci9VRSA8NjZmODMwMTQzMTgyMmE4NjIyZmUwYjFmMTA2MjY3OWMyZjY5OTdkNDZhMjFiYjEyNjQ3NGEwZTQwZjM3ZTc0NT4KL1Blcm1zIDxjNDFhNDFkYWViNWQyNDdiMTI5OGZlMjRkODEwNDc3MT4KPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY0IDAwMDAwIG4gCjAwMDAwMDAxMjMgMDAwMDAgbiAKMDAwMDAwMDI1MSAwMDAwMCBuIAowMDAwMDAwNDM1IDAwMDAwIG4gCjAwMDAwMDA1MDUgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA3Ci9Sb290IDEgMCBSCi9JRCBbIDwzY2Q2MTRiYmNkNzIzMDcwMzBhZDcxNGM5Y2FlNTc2Yz4gPDNjZDYxNGJiY2Q3MjMwNzAzMGFkNzE0YzljYWU1NzZjPiBdCi9FbmNyeXB0IDYgMCBSCj4+CnN0YXJ0eHJlZgoxMDYwCiUlRU9GCg==",
};
const LOCKED: Record<string, string> = {
	"RC4 128-bit":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggODAKPj4Kc3RyZWFtCnj9wdW9/lL0Ut4VnSVHvvHOYIPOpQeYjWGp5aZLMUl6iRhpNTkPNssc9rWao4+lhXAK1tDq+lLwwH2RLRy5t7LS6/CZPouAgTW4SD10nwmyCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgMgovUiAzCi9MZW5ndGggMTI4Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDBlYTdjZTkyZWUxODAzYTMyMzdhYmExOTZiNzM3ZmI4ZDUxMmYxMDJlODI4MDNhOWE4MDg2NDM0MTc4N2FiZGM+Ci9VIDw5ZTdhNTE1MGE4ZWNjZmU0YWUxOWZhNGI1YTdhYjIxZTI4YmY0ZTVlNGU3NThhNDE2NDAwNGU1NmZmZmEwMTA4Pgo+PgplbmRvYmoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNjQgMDAwMDAgbiAKMDAwMDAwMDEyMyAwMDAwMCBuIAowMDAwMDAwMjUxIDAwMDAwIG4gCjAwMDAwMDA0MDIgMDAwMDAgbiAKMDAwMDAwMDQ3MiAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDcKL1Jvb3QgMSAwIFIKL0lEIFsgPDAyZGM2YjljOGFjMmUxNDBiMmMzMTViYWUwOGM1YjQ4PiA8MDJkYzZiOWM4YWMyZTE0MGIyYzMxNWJhZTA4YzViNDg+IF0KL0VuY3J5cHQgNiAwIFIKPj4Kc3RhcnR4cmVmCjY4NwolJUVPRgo=",
	"AES-256 (R6)":
		"JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwovUGFnZXMgMiAwIFIKPj4KZW5kb2JqCjIgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDIgMCBSCi9NZWRpYUJveCBbIDAgMCA2MTIgNzkyIF0KL0NvbnRlbnRzIDQgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0YxIDUgMCBSCj4+Cj4+Cj4+CmVuZG9iago0IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggMTEyCj4+CnN0cmVhbQp3fT5uX3rOBUPnPrfTMME4e1C2PIOYJ8RQyllbSPaoNcWcLi0kTz3sdqiOJ2E2+1CVR9XasLxVrCLo8UNiFJLlNngEuN+lWJ6UicxAPYc/lfSzT/VvdVMBOz9NAMg5cnzyc0LG+5pERr1Bf9GRbfNqCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKPj4KZW5kb2JqCjYgMCBvYmoKPDwKL1YgNQovUiA2Ci9MZW5ndGggMjU2Ci9QIDQyOTQ5NjcyOTIKL0ZpbHRlciAvU3RhbmRhcmQKL08gPDhmMTY2NjNhYjM2MjdjZjg2YmExOTZlYzMwMzRhNTE5NWQwZDI5Y2MxZDFkZTg1MmNkNjI0NTIzNWQxZDY5ZjJlZDk1YTgwYWE5YWY5MWYxZmZjNGYwZTVkOGZkZGNjOD4KL1UgPDYzYTcxM2UzNTJjNzIxNDBjZDNkYjRkZjhmYjUyZTkwOTFhMTkyMzdiMWUyMDU4MjhhYmZiMTNjNzU3MGFmYzM3ZDA4NTc3NDNkZTA0ODMzMTdmZmZlOWU2NWY3OGEzNT4KL0NGIDw8Ci9TdGRDRiA8PAovQXV0aEV2ZW50IC9Eb2NPcGVuCi9DRk0gL0FFU1YzCi9MZW5ndGggMzIKPj4KPj4KL1N0bUYgL1N0ZENGCi9TdHJGIC9TdGRDRgovT0UgPDBjOGVjMDE3NDY0MTE2MTcwMmM1ZDEyZDVkMDNhMGJhZDg3Y2U1NzU4MGI4OTQwZTlhOTUyN2QzMzUzZDg1MjU+Ci9VRSA8ZTRiZDc5ZDQ3Yjg2ZTZkMTg4NjNjNWJhZjU5MmQyZTc5YTQ1N2NhOTE4YjM1NDU0OWYyMjlkNDdhZjZiZGRhZT4KL1Blcm1zIDxhNTAzZTU3M2ZkZjgxNjRmYjUxMjNlZDUxZTYwZWVhMz4KPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY0IDAwMDAwIG4gCjAwMDAwMDAxMjMgMDAwMDAgbiAKMDAwMDAwMDI1MSAwMDAwMCBuIAowMDAwMDAwNDM1IDAwMDAwIG4gCjAwMDAwMDA1MDUgMDAwMDAgbiAKdHJhaWxlcgo8PAovU2l6ZSA3Ci9Sb290IDEgMCBSCi9JRCBbIDxhYTQzOTc1OTRiNWFmMmVlZjYyODAwZGMyNzlmZWQ2MT4gPGFhNDM5NzU5NGI1YWYyZWVmNjI4MDBkYzI3OWZlZDYxPiBdCi9FbmNyeXB0IDYgMCBSCj4+CnN0YXJ0eHJlZgoxMDYwCiUlRU9GCg==",
};

const TEXT = "Encrypted hello Second secret line";

let folder: string;
beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "hitchquill-enc-"));
});
afterAll(async () => {
	await rm(folder, { recursive: true, force: true });
});

const bytes = (base64: string) => Buffer.from(base64, "base64");
const normal = (text: string) => text.replace(/\s+/g, " ").trim();

describe("reading encrypted PDFs that open without a password", () => {
	it("reads the unencrypted original", () => {
		expect(normal(extractPdfText(bytes(PLAIN)).pages[0]?.text ?? "")).toBe(
			TEXT,
		);
	});

	for (const [name, data] of Object.entries(ENCRYPTED))
		it(`reads ${name}`, () => {
			expect(normal(extractPdfText(bytes(data)).pages[0]?.text ?? "")).toBe(
				TEXT,
			);
		});

	for (const [name, data] of Object.entries(LOCKED))
		it(`refuses ${name}: it needs a password`, () => {
			expect(() => extractPdfText(bytes(data))).toThrow(/password protected/);
		});

	it("reads the same text through readDocument", async () => {
		const path = join(folder, "aes256.pdf");
		await writeFile(path, bytes(ENCRYPTED["AES-256 (R6)"] as string));
		const result = await readDocument(path);
		expect(normal(result.text)).toContain(TEXT);
	});

	it("refuses a locked file through readDocument", async () => {
		const path = join(folder, "locked.pdf");
		await writeFile(path, bytes(LOCKED["AES-256 (R6)"] as string));
		await expect(readDocument(path)).rejects.toThrow(/password protected/);
	});
});

describe("RC4", () => {
	it("matches the published test vector", () => {
		expect(
			rc4(Buffer.from("Key"), Buffer.from("Plaintext")).toString("hex"),
		).toBe("bbf316e8d940af0ad3");
		expect(rc4(Buffer.from("Wiki"), Buffer.from("pedia")).toString("hex")).toBe(
			"1021bf0420",
		);
	});
});

// Files encrypted by Apple's PDFKit (AES-128) agree with PDFKit's own text.
const onMac = process.platform === "darwin" && existsSync("/usr/bin/osascript");
const ENCRYPT_SCRIPT = `
function run(argv) {
	ObjC.import("PDFKit");
	var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
	var options = $.NSMutableDictionary.alloc.init;
	options.setObjectForKey($(argv[2]), $.PDFDocumentOwnerPasswordOption);
	if (argv[3]) options.setObjectForKey($(argv[3]), $.PDFDocumentUserPasswordOption);
	return String(doc.writeToFileWithOptions($(argv[1]), options));
}`;

describe("PDFs encrypted by the system's PDF library", () => {
	it.skipIf(!onMac)(
		"read the same text as PDFKit does",
		async () => {
			const plain = join(folder, "plain.pdf");
			await writeFile(plain, bytes(PLAIN));
			const owned = join(folder, "owned.pdf");
			execFileSync("/usr/bin/osascript", [
				"-l",
				"JavaScript",
				"-e",
				ENCRYPT_SCRIPT,
				plain,
				owned,
				"owner",
				"",
			]);
			const ours = extractPdfText(await readFile(owned));
			const theirs = await readWithPdfKit(owned, undefined, 100_000);
			expect(theirs).toBeDefined();
			expect(normal(ours.pages[0]?.text ?? "")).toBe(TEXT);
			expect(normal(theirs?.pages[0]?.text ?? "")).toBe(TEXT);
		},
		30_000,
	);

	it.skipIf(!onMac)(
		"with a user password are refused",
		async () => {
			const plain = join(folder, "plain2.pdf");
			await writeFile(plain, bytes(PLAIN));
			const locked = join(folder, "locked-kit.pdf");
			execFileSync("/usr/bin/osascript", [
				"-l",
				"JavaScript",
				"-e",
				ENCRYPT_SCRIPT,
				plain,
				locked,
				"owner",
				"pw",
			]);
			const lockedBytes = await readFile(locked);
			await expect(readDocument(locked)).rejects.toThrow(/password protected/);
			expect(() => extractPdfText(lockedBytes)).toThrow(/password protected/);
		},
		30_000,
	);
});
