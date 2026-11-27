import { fileTransfer } from '../src/native/fileTransfer';

describe('fileTransfer native bridge', () => {
  it('gracefully degrades when native module is absent in test environment', async () => {
    // In Jest environment, native Expo module is absent by default
    expect(fileTransfer.getLocalIpAddresses()).toEqual([]);

    // Listeners return safe removal handle without crashing
    const statusSub = fileTransfer.addStatusListener(() => {});
    expect(typeof statusSub.remove).toBe('function');
    statusSub.remove();

    const progressSub = fileTransfer.addProgressListener(() => {});
    expect(typeof progressSub.remove).toBe('function');
    progressSub.remove();

    // Cancellation returns false safely
    const cancelRes = await fileTransfer.cancelTransfer('non-existent');
    expect(cancelRes).toBe(false);

    // Stop server returns false safely
    const stopRes = await fileTransfer.stopServer('non-existent');
    expect(stopRes).toBe(false);
  });
});
